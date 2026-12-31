import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { randomUUID } from 'crypto';
import { OrderStatusEnum, Prisma } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import {
  DEFAULT_KICKCOINS_SETTINGS,
  KickCoinsSettings,
  addDays,
  calculatePartialReturnCoinShare,
  calculateUsableCoins,
  coinsToPaise,
  coinsToRupees,
  computeReturnedCoinExpiry,
  findTierForOrderAmount,
  floorToCoinStep,
  normalizeKickCoinsSettings,
  rollScratchCardCoins,
  rupeesToPaise,
  validateKickCoinsSettings,
} from './kickcoins-rules.util';

export const KICKCOINS_SETTINGS_KEY = 'kickcoins';

type DbLike = PrismaService | Prisma.TransactionClient;

/** Customer-safe scratch card projection (NEVER includes `coinsAmount` until scratched!). */
export interface PublicScratchCard {
  id: string;
  orderId: string;
  status: 'UNSCRATCHED' | 'SCRATCHED' | 'EXPIRED' | 'REVOKED';
  maxCoins: number;
  maxRupees: number;
  coinsAmount: number | null;
  rupeesAmount: number | null;
  issuedAt: string;
  expiresAt: string;
  daysLeft: number;
  scratchedAt: string | null;
  coinStatus: 'PENDING' | 'LOCKED' | 'USABLE' | 'EXPIRED' | 'REVOKED' | null;
  usableAt: string | null;
  coinExpiresAt: string | null;
}

@Injectable()
export class KickCoinsService {
  private readonly logger = new Logger(KickCoinsService.name);

  constructor(private readonly prisma: PrismaService) {}

  // ──────────────────────────────────────────────────────────────
  // Settings helpers
  // ──────────────────────────────────────────────────────────────

  async getSettings(db: DbLike = this.prisma): Promise<KickCoinsSettings> {
    if (typeof (db as any).systemSetting?.findUnique !== 'function') {
      return normalizeKickCoinsSettings(DEFAULT_KICKCOINS_SETTINGS);
    }
    const row = await db.systemSetting.findUnique({
      where: { key: KICKCOINS_SETTINGS_KEY },
    });
    return normalizeKickCoinsSettings(row?.value);
  }

  async updateSettings(raw: Partial<KickCoinsSettings>) {
    const current = await this.getSettings();
    const merged = normalizeKickCoinsSettings({
      ...current,
      ...raw,
      tiers: raw.tiers ?? current.tiers,
      chances: raw.chances ? { ...current.chances, ...raw.chances } : current.chances,
    });

    // Stamp launch timestamp the first time KickCoins is turned ON so pre-launch
    // orders never receive scratch cards.
    if (merged.enabled && !merged.launchedAt) {
      merged.launchedAt = new Date().toISOString();
    }

    const errors = validateKickCoinsSettings(merged);
    if (errors.length > 0) {
      throw new BadRequestException(errors.join(' '));
    }

    await this.prisma.systemSetting.upsert({
      where: { key: KICKCOINS_SETTINGS_KEY },
      update: { group: 'kickcoins', value: merged as any, isSecret: false },
      create: {
        key: KICKCOINS_SETTINGS_KEY,
        group: 'kickcoins',
        value: merged as any,
        isSecret: false,
      },
    });

    return merged;
  }

  async getReturnWindowDays(db: DbLike = this.prisma): Promise<number> {
    if (typeof (db as any).systemSetting?.findUnique !== 'function') {
      return 7;
    }
    const row = await db.systemSetting.findUnique({
      where: { key: 'delivery' },
    });
    const days = Number((row?.value as any)?.returnWindowDays ?? 7);
    return Number.isFinite(days) && days >= 0 ? Math.floor(days) : 7;
  }

  async getPublicConfig() {
    const settings = await this.getSettings();
    const returnWindowDays = await this.getReturnWindowDays();
    return {
      enabled: settings.enabled,
      coinsPerRupee: 10,
      tiers: settings.tiers,
      chances: settings.chances,
      redeemPercent: settings.redeemPercent,
      maxCoinsPerOrder: settings.maxCoinsPerOrder,
      maxRupeesPerOrder: coinsToRupees(settings.maxCoinsPerOrder),
      cardExpiryDays: settings.cardExpiryDays,
      coinExpiryDays: settings.coinExpiryDays,
      returnWindowDays,
      returnedCoinMinDays: settings.returnedCoinMinDays,
      thousandCoinLimitCount: settings.thousandCoinLimitCount,
      thousandCoinWindowDays: settings.thousandCoinWindowDays,
      thousandCoinFallbackCap: settings.thousandCoinFallbackCap,
      antiCheatWindowDays: settings.antiCheatWindowDays,
    };
  }

  // ──────────────────────────────────────────────────────────────
  // Wallet locking & idempotent ledger helper
  // ──────────────────────────────────────────────────────────────

  private async ensureAndLockWallet(tx: Prisma.TransactionClient, userId: string) {
    if (typeof (tx as any).kickCoinWallet?.upsert === 'function') {
      await tx.kickCoinWallet.upsert({
        where: { userId },
        create: { userId },
        update: {},
      });
    }
    // Real Postgres row lock prevents two concurrent checkouts from spending
    // the same coins. Safely degrades in unit tests with mocked Prisma.
    if (typeof (tx as any).$queryRaw === 'function') {
      await tx.$queryRaw`SELECT "userId" FROM "kick_coin_wallets" WHERE "userId" = ${userId} FOR UPDATE`;
    }
    return tx.kickCoinWallet.findUnique({ where: { userId } });
  }

  private async writeLedgerOnce(
    tx: Prisma.TransactionClient,
    entry: {
      eventKey: string;
      userId: string;
      orderId?: string | null;
      scratchCardId?: string | null;
      lotId?: string | null;
      type: string;
      coinsDelta: number;
      balanceAfter?: number | null;
      note?: string | null;
      actorType?: string;
      actorId?: string | null;
      metadata?: any;
    },
  ): Promise<boolean> {
    if (typeof (tx as any).kickCoinLedger?.findUnique === 'function') {
      const exists = await tx.kickCoinLedger.findUnique({
        where: { eventKey: entry.eventKey },
        select: { id: true },
      });
      if (exists) return false;
    }

    await tx.kickCoinLedger.create({
      data: {
        id: randomUUID(),
        eventKey: entry.eventKey,
        userId: entry.userId,
        orderId: entry.orderId ?? null,
        scratchCardId: entry.scratchCardId ?? null,
        lotId: entry.lotId ?? null,
        type: entry.type,
        coinsDelta: Math.round(entry.coinsDelta),
        balanceAfter: entry.balanceAfter ?? null,
        note: entry.note ?? null,
        actorType: entry.actorType ?? 'SYSTEM',
        actorId: entry.actorId ?? null,
        metadata: entry.metadata ?? undefined,
      },
    });
    return true;
  }

  private async syncWalletCache(tx: Prisma.TransactionClient, userId: string) {
    const [lots, reservations] = await Promise.all([
      tx.kickCoinLot.findMany({
        where: {
          userId,
          status: { in: ['PENDING', 'LOCKED', 'USABLE'] },
          remainingCoins: { gt: 0 },
        },
        select: { status: true, remainingCoins: true },
      }),
      tx.kickCoinReservation.findMany({
        where: { userId, status: 'RESERVED' },
        select: { coins: true },
      }),
    ]);

    let usable = 0;
    let pending = 0;
    let locked = 0;
    for (const lot of lots) {
      if (lot.status === 'USABLE') usable += lot.remainingCoins;
      else if (lot.status === 'PENDING') pending += lot.remainingCoins;
      else if (lot.status === 'LOCKED') locked += lot.remainingCoins;
    }
    const reserved = reservations.reduce((acc, r) => acc + r.coins, 0);

    await tx.kickCoinWallet.upsert({
      where: { userId },
      create: {
        userId,
        usableCoinsCache: usable,
        pendingCoinsCache: pending,
        lockedCoinsCache: locked,
        reservedCoinsCache: reserved,
      },
      update: {
        usableCoinsCache: usable,
        pendingCoinsCache: pending,
        lockedCoinsCache: locked,
        reservedCoinsCache: reserved,
      },
    });

    return { usable, pending, locked, reserved };
  }

  /**
   * Lazy settlement executed on reads, checkout, scratch, and cron so sleeping
   * servers never serve expired cards/coins or leave matured lots locked.
   */
  async settleUserState(tx: Prisma.TransactionClient, userId: string, now = new Date()) {
    const settings = await this.getSettings(tx);

    // 1. Expire unscratched cards past expiresAt
    const expiredCards = await tx.kickCoinScratchCard.findMany({
      where: {
        userId,
        status: 'UNSCRATCHED',
        expiresAt: { lte: now },
      },
      select: { id: true, orderId: true },
    });
    for (const card of expiredCards) {
      const updated = await tx.kickCoinScratchCard.updateMany({
        where: { id: card.id, status: 'UNSCRATCHED' },
        data: { status: 'EXPIRED' },
      });
      if (updated.count > 0) {
        await this.writeLedgerOnce(tx, {
          eventKey: `card_expire:${card.id}`,
          userId,
          orderId: card.orderId,
          scratchCardId: card.id,
          type: 'CARD_EXPIRED',
          coinsDelta: 0,
          note: 'Scratch card expired before it was scratched',
        });
      }
    }

    // 2. Unlock LOCKED lots whose return window elapsed AND have no open return
    const lockedLots = await tx.kickCoinLot.findMany({
      where: {
        userId,
        status: 'LOCKED',
        usableAt: { lte: now },
        remainingCoins: { gt: 0 },
      },
      include: {
        order: {
          select: {
            id: true,
            orderStatus: true,
            returns: { select: { id: true, status: true } },
          },
        },
      },
    });
    for (const lot of lockedLots) {
      const hasOpenReturn = Boolean(
        lot.order?.returns?.some(
          (r) => !['RETURN_REJECTED', 'REFUNDED', 'COD_REFUNDED'].includes(r.status),
        ),
      );
      if (hasOpenReturn || lot.order?.orderStatus === OrderStatusEnum.RETURN_INITIATED) {
        continue;
      }
      const usableAt = lot.usableAt ?? now;
      const expiresAt = addDays(usableAt, settings.coinExpiryDays);
      const claim = await tx.kickCoinLot.updateMany({
        where: { id: lot.id, status: 'LOCKED' },
        data: { status: 'USABLE', expiresAt },
      });
      if (claim.count > 0) {
        await this.writeLedgerOnce(tx, {
          eventKey: `lot_unlock:${lot.id}`,
          userId,
          orderId: lot.orderId,
          scratchCardId: lot.scratchCardId,
          lotId: lot.id,
          type: 'UNLOCKED',
          coinsDelta: 0,
          note: 'KickCoins are now ready to use',
        });
      }
    }

    // 3. Expire USABLE lots past expiresAt (FIFO safety)
    const expirableLots = await tx.kickCoinLot.findMany({
      where: {
        userId,
        status: 'USABLE',
        expiresAt: { lte: now },
        remainingCoins: { gt: 0 },
      },
      select: { id: true, orderId: true, scratchCardId: true, remainingCoins: true },
    });
    for (const lot of expirableLots) {
      const claim = await tx.kickCoinLot.updateMany({
        where: { id: lot.id, status: 'USABLE', remainingCoins: lot.remainingCoins },
        data: { status: 'EXPIRED', remainingCoins: 0 },
      });
      if (claim.count > 0) {
        await this.writeLedgerOnce(tx, {
          eventKey: `lot_expire:${lot.id}`,
          userId,
          orderId: lot.orderId,
          scratchCardId: lot.scratchCardId,
          lotId: lot.id,
          type: 'EXPIRED',
          coinsDelta: -lot.remainingCoins,
          note: `${lot.remainingCoins} KickCoins expired`,
        });
      }
    }

    return this.syncWalletCache(tx, userId);
  }

  // ──────────────────────────────────────────────────────────────
  // Card projection (strictly hides coinsAmount before scratching!)
  // ──────────────────────────────────────────────────────────────

  private toPublicCard(card: any, now = new Date()): PublicScratchCard {
    const revealed = card.status === 'SCRATCHED' || (card.status === 'REVOKED' && Boolean(card.scratchedAt));
    const msLeft = Math.max(0, new Date(card.expiresAt).getTime() - now.getTime());
    const daysLeft = card.status === 'UNSCRATCHED' ? Math.max(0, Math.ceil(msLeft / (24 * 60 * 60 * 1000))) : 0;
    const displayMax = card.currentMaxCoins ?? card.tierMaxCoins;

    return {
      id: card.id,
      orderId: card.orderId,
      status: card.status,
      maxCoins: displayMax,
      maxRupees: coinsToRupees(displayMax),
      coinsAmount: revealed ? card.coinsAmount : null,
      rupeesAmount: revealed ? coinsToRupees(card.coinsAmount) : null,
      issuedAt: new Date(card.issuedAt).toISOString(),
      expiresAt: new Date(card.expiresAt).toISOString(),
      daysLeft,
      scratchedAt: card.scratchedAt ? new Date(card.scratchedAt).toISOString() : null,
      coinStatus: card.lot?.status ?? null,
      usableAt: card.lot?.usableAt ? new Date(card.lot.usableAt).toISOString() : null,
      coinExpiresAt: card.lot?.expiresAt ? new Date(card.lot.expiresAt).toISOString() : null,
    };
  }

  // ──────────────────────────────────────────────────────────────
  // Issue Scratch Card (called on COD placement / Online payment capture)
  // ──────────────────────────────────────────────────────────────

  async issueScratchCardForOrder(
    tx: Prisma.TransactionClient,
    params: {
      orderId: string;
      userId: string;
      orderAmountPaise: number;
      orderCreatedAt?: Date;
      now?: Date;
    },
  ): Promise<PublicScratchCard | null> {
    const settings = await this.getSettings(tx);
    if (!settings.enabled) return null;

    // No cards for orders placed before launch.
    const orderTime = params.orderCreatedAt ?? params.now ?? new Date();
    if (settings.launchedAt && orderTime.getTime() < new Date(settings.launchedAt).getTime()) {
      return null;
    }

    // Check idempotency: one scratch card per order
    const existing = await tx.kickCoinScratchCard.findUnique({
      where: { orderId: params.orderId },
      include: { lot: true },
    });
    if (existing) {
      return this.toPublicCard(existing, params.now ?? new Date());
    }

    const tier = findTierForOrderAmount(params.orderAmountPaise, settings.tiers);
    if (!tier) return null;

    const now = params.now ?? new Date();
    const wallet = await this.ensureAndLockWallet(tx, params.userId);

    // 6-month 1000-coin cap (max 2 non-revoked 1000-coin awards in trailing 180 days)
    const sixMonthCutoff = addDays(now, -settings.thousandCoinWindowDays);
    const highAwardsCount = await tx.kickCoinScratchCard.count({
      where: {
        userId: params.userId,
        status: { not: 'REVOKED' },
        coinsAmount: { gte: 1000 },
        issuedAt: { gte: sixMonthCutoff },
      },
    });
    const sixMonthCapReached =
      settings.thousandCoinLimitCount >= 0 &&
      highAwardsCount >= settings.thousandCoinLimitCount;

    // 30-day cancel-and-reorder anti-cheat cap (cleared on any DELIVERED order)
    let antiCheatMaxCoins: number | null = null;
    if (
      wallet?.antiCheatMaxCoins !== null &&
      wallet?.antiCheatMaxCoins !== undefined &&
      wallet?.antiCheatExpiresAt &&
      new Date(wallet.antiCheatExpiresAt).getTime() > now.getTime()
    ) {
      antiCheatMaxCoins = wallet.antiCheatMaxCoins;
    }

    const roll = rollScratchCardCoins(tier, settings.chances, {
      sixMonthCapReached,
      sixMonthFallbackCap: settings.thousandCoinFallbackCap,
      antiCheatMaxCoins,
    });

    const card = await tx.kickCoinScratchCard.create({
      data: {
        id: randomUUID(),
        userId: params.userId,
        orderId: params.orderId,
        orderAmountPaise: Math.max(0, Math.round(params.orderAmountPaise)),
        tierMinCoins: tier.minCoins,
        tierMaxCoins: tier.maxCoins,
        currentMaxCoins: tier.maxCoins,
        coinsAmount: roll.coins,
        status: 'UNSCRATCHED',
        cappedBySixMonthLimit: roll.cappedBySixMonthLimit,
        cappedByAntiCheat: roll.cappedByAntiCheat,
        issuedAt: now,
        expiresAt: addDays(now, settings.cardExpiryDays),
      },
      include: { lot: true },
    });

    await this.writeLedgerOnce(tx, {
      eventKey: `card_issue:${params.orderId}`,
      userId: params.userId,
      orderId: params.orderId,
      scratchCardId: card.id,
      type: 'CARD_ISSUED',
      coinsDelta: 0,
      note: `Scratch card issued (up to ${tier.maxCoins} KickCoins)`,
    });

    return this.toPublicCard(card, now);
  }

  // ──────────────────────────────────────────────────────────────
  // Scratch API (owner only, safe if called twice, hides amount prior)
  // ──────────────────────────────────────────────────────────────

  async scratchCard(userId: string, cardId: string, now = new Date()) {
    return this.prisma.$transaction(async (tx) => {
      await this.ensureAndLockWallet(tx, userId);
      await this.settleUserState(tx, userId, now);

      const card = await tx.kickCoinScratchCard.findUnique({
        where: { id: cardId },
        include: {
          order: {
            select: {
              id: true,
              orderNumber: true,
              orderStatus: true,
              deliveryDate: true,
              returns: { select: { id: true, status: true } },
            },
          },
          lot: true,
        },
      });

      if (!card || card.userId !== userId) {
        throw new NotFoundException('Scratch card not found.');
      }

      if (card.status === 'SCRATCHED') {
        return {
          success: true,
          alreadyScratched: true,
          card: this.toPublicCard(card, now),
        };
      }

      if (card.status === 'EXPIRED' || new Date(card.expiresAt).getTime() <= now.getTime()) {
        if (card.status !== 'EXPIRED') {
          await tx.kickCoinScratchCard.updateMany({
            where: { id: card.id, status: 'UNSCRATCHED' },
            data: { status: 'EXPIRED' },
          });
        }
        throw new ConflictException('This scratch card has expired.');
      }

      if (card.status === 'REVOKED') {
        throw new ConflictException('This scratch card is no longer valid because the order was cancelled or returned.');
      }

      const settings = await this.getSettings(tx);
      const returnWindowDays = await this.getReturnWindowDays(tx);

      // Determine immediate lot status based on order delivery/return state
      const orderStatus = card.order?.orderStatus;
      const deliveredAt = card.order?.deliveryDate ? new Date(card.order.deliveryDate) : null;
      const hasOpenReturn = Boolean(
        card.order?.returns?.some(
          (r) => !['RETURN_REJECTED', 'REFUNDED', 'COD_REFUNDED'].includes(r.status),
        ),
      );

      let lotStatus: 'PENDING' | 'LOCKED' | 'USABLE' = 'PENDING';
      let usableAt: Date | null = null;
      let expiresAt: Date | null = null;

      if (orderStatus === OrderStatusEnum.DELIVERED && deliveredAt) {
        const computedUsableAt = addDays(deliveredAt, returnWindowDays);
        usableAt = computedUsableAt;
        if (!hasOpenReturn && now.getTime() >= computedUsableAt.getTime()) {
          lotStatus = 'USABLE';
          expiresAt = addDays(now, settings.coinExpiryDays);
        } else {
          lotStatus = 'LOCKED';
        }
      } else if (orderStatus === OrderStatusEnum.RETURN_INITIATED) {
        lotStatus = 'LOCKED';
      }

      const claim = await tx.kickCoinScratchCard.updateMany({
        where: { id: card.id, userId, status: 'UNSCRATCHED' },
        data: { status: 'SCRATCHED', scratchedAt: now },
      });

      if (claim.count === 0) {
        const fresh = await tx.kickCoinScratchCard.findUnique({
          where: { id: card.id },
          include: { lot: true },
        });
        return {
          success: true,
          alreadyScratched: true,
          card: this.toPublicCard(fresh, now),
        };
      }

      const lot = await tx.kickCoinLot.create({
        data: {
          id: randomUUID(),
          userId,
          orderId: card.orderId,
          scratchCardId: card.id,
          source: 'SCRATCH_CARD',
          status: lotStatus,
          originalCoins: card.coinsAmount,
          remainingCoins: card.coinsAmount,
          deliveredAt,
          usableAt,
          expiresAt,
        },
      });

      const wallet = await this.syncWalletCache(tx, userId);

      await this.writeLedgerOnce(tx, {
        eventKey: `card_scratch:${card.id}`,
        userId,
        orderId: card.orderId,
        scratchCardId: card.id,
        lotId: lot.id,
        type: 'EARNED',
        coinsDelta: card.coinsAmount,
        balanceAfter: wallet.usable,
        note:
          lotStatus === 'USABLE'
            ? `Scratched ${card.coinsAmount} KickCoins (ready to use)`
            : lotStatus === 'LOCKED'
              ? `Scratched ${card.coinsAmount} KickCoins (locked until return window ends)`
              : `Scratched ${card.coinsAmount} KickCoins (coming after delivery)`,
        actorType: 'CUSTOMER',
        actorId: userId,
      });

      const updatedCard = {
        ...card,
        status: 'SCRATCHED',
        scratchedAt: now,
        lot,
      };

      return {
        success: true,
        alreadyScratched: false,
        card: this.toPublicCard(updatedCard, now),
      };
    });
  }

  // ──────────────────────────────────────────────────────────────
  // Reads: summary, cards, history, quote
  // ──────────────────────────────────────────────────────────────

  async getSummary(userId: string, now = new Date()) {
    return this.prisma.$transaction(async (tx) => {
      const settings = await this.getSettings(tx);
      await this.ensureAndLockWallet(tx, userId);
      const balances = await this.settleUserState(tx, userId, now);

      const nextExpiringLot = await tx.kickCoinLot.findFirst({
        where: {
          userId,
          status: 'USABLE',
          remainingCoins: { gt: 0 },
          expiresAt: { gt: now },
        },
        orderBy: { expiresAt: 'asc' },
        select: { remainingCoins: true, expiresAt: true },
      });

      const cards = await tx.kickCoinScratchCard.findMany({
        where: { userId, status: 'UNSCRATCHED', expiresAt: { gt: now } },
        orderBy: { expiresAt: 'asc' },
        include: { lot: true },
      });

      return {
        enabled: settings.enabled,
        usableCoins: balances.usable,
        usableRupees: coinsToRupees(balances.usable),
        pendingCoins: balances.pending,
        pendingRupees: coinsToRupees(balances.pending),
        lockedCoins: balances.locked,
        lockedRupees: coinsToRupees(balances.locked),
        reservedCoins: balances.reserved,
        nextExpiry: nextExpiringLot?.expiresAt
          ? {
              coins: nextExpiringLot.remainingCoins,
              rupees: coinsToRupees(nextExpiringLot.remainingCoins),
              expiresAt: new Date(nextExpiringLot.expiresAt).toISOString(),
            }
          : null,
        unscratchedCardsCount: cards.length,
        unscratchedCards: cards.map((c) => this.toPublicCard(c, now)),
      };
    });
  }

  async getCards(userId: string, now = new Date()) {
    return this.prisma.$transaction(async (tx) => {
      await this.ensureAndLockWallet(tx, userId);
      await this.settleUserState(tx, userId, now);
      const cards = await tx.kickCoinScratchCard.findMany({
        where: { userId },
        orderBy: { issuedAt: 'desc' },
        include: { lot: true },
      });
      return cards.map((c) => this.toPublicCard(c, now));
    });
  }

  async getCardForUser(userId: string, cardId: string, now = new Date()) {
    return this.prisma.$transaction(async (tx) => {
      await this.ensureAndLockWallet(tx, userId);
      await this.settleUserState(tx, userId, now);
      const card = await tx.kickCoinScratchCard.findFirst({
        where: { id: cardId, userId },
        include: { lot: true },
      });
      if (!card) throw new NotFoundException('Scratch card not found.');
      return this.toPublicCard(card, now);
    });
  }

  async getHistory(
    userId: string,
    opts: { filter?: string; page?: number; limit?: number } = {},
  ) {
    const page = Math.max(1, opts.page || 1);
    const limit = Math.min(50, Math.max(1, opts.limit || 20));
    const filter = (opts.filter || 'all').toLowerCase();

    let types: string[] | undefined;
    if (filter === 'earned') {
      types = ['EARNED', 'ADMIN_ADD', 'RETURNED_TO_WALLET', 'RELEASED'];
    } else if (filter === 'used') {
      types = ['USED', 'RESERVED', 'ADMIN_REMOVE', 'REVOKED', 'PARTIAL_ADJUST'];
    } else if (filter === 'expired') {
      types = ['EXPIRED', 'CARD_EXPIRED'];
    }

    const where: any = {
      userId,
      ...(types ? { type: { in: types } } : { type: { not: 'CARD_ISSUED' } }),
    };

    const [items, total] = await Promise.all([
      this.prisma.kickCoinLedger.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        skip: (page - 1) * limit,
        take: limit,
        include: { order: { select: { orderNumber: true } } },
      }),
      this.prisma.kickCoinLedger.count({ where }),
    ]);

    return {
      items: items.map((item) => ({
        id: item.id,
        type: item.type,
        coinsDelta: item.coinsDelta,
        rupeesDelta: coinsToRupees(item.coinsDelta),
        note: item.note,
        orderNumber: item.order?.orderNumber ?? null,
        createdAt: item.createdAt.toISOString(),
      })),
      pagination: {
        total,
        page,
        limit,
        totalPages: Math.max(1, Math.ceil(total / limit)),
      },
    };
  }

  async getCheckoutQuote(
    userId: string,
    params: {
      orderAmountPaise: number;
      grandTotalBeforeCoinsPaise: number;
      hasActiveCoupon?: boolean;
    },
    now = new Date(),
  ) {
    return this.prisma.$transaction(async (tx) => {
      const settings = await this.getSettings(tx);
      await this.ensureAndLockWallet(tx, userId);
      const balances = await this.settleUserState(tx, userId, now);

      const calc = calculateUsableCoins({
        usableBalance: balances.usable,
        orderAmountPaise: params.orderAmountPaise,
        grandTotalBeforeCoinsPaise: params.grandTotalBeforeCoinsPaise,
        settings,
        hasActiveCoupon: params.hasActiveCoupon,
      });

      const earnTier = settings.enabled
        ? findTierForOrderAmount(params.orderAmountPaise, settings.tiers)
        : null;

      return {
        enabled: settings.enabled,
        usableBalance: balances.usable,
        usableBalanceRupees: coinsToRupees(balances.usable),
        eligible: calc.eligible,
        blockedReason: calc.blockedReason,
        coinsToUse: calc.maxUsableCoins,
        discountPaise: calc.discountPaise,
        discountRupees: calc.discountRupees,
        finalPayablePaise: calc.finalPayablePaise,
        finalPayableRupees: calc.finalPayableRupees,
        willGetScratchCard: Boolean(settings.enabled && earnTier),
        scratchCardMaxCoins: earnTier?.maxCoins ?? 0,
      };
    });
  }

  // ──────────────────────────────────────────────────────────────
  // Atomic FIFO Reserve / Commit / Release (safe across 2 concurrent checkouts)
  // ──────────────────────────────────────────────────────────────

  async reserveCoinsForOrder(
    tx: Prisma.TransactionClient,
    params: {
      userId: string;
      orderId: string;
      orderAmountPaise: number;
      grandTotalBeforeCoinsPaise: number;
      hasActiveCoupon?: boolean;
      commitImmediately?: boolean;
      now?: Date;
    },
  ): Promise<{ coinsUsed: number; discountPaise: number }> {
    const now = params.now ?? new Date();
    const settings = await this.getSettings(tx);
    if (!settings.enabled) {
      return { coinsUsed: 0, discountPaise: 0 };
    }

    await this.ensureAndLockWallet(tx, params.userId);
    const balances = await this.settleUserState(tx, params.userId, now);

    const calc = calculateUsableCoins({
      usableBalance: balances.usable,
      orderAmountPaise: params.orderAmountPaise,
      grandTotalBeforeCoinsPaise: params.grandTotalBeforeCoinsPaise,
      settings,
      hasActiveCoupon: params.hasActiveCoupon,
    });

    if (calc.maxUsableCoins <= 0) {
      return { coinsUsed: 0, discountPaise: 0 };
    }

    // Oldest-expiring lots first (FIFO)
    const lots = await tx.kickCoinLot.findMany({
      where: {
        userId: params.userId,
        status: 'USABLE',
        remainingCoins: { gt: 0 },
        OR: [{ expiresAt: null }, { expiresAt: { gt: now } }],
      },
      orderBy: [{ expiresAt: 'asc' }, { createdAt: 'asc' }],
    });

    let needed = calc.maxUsableCoins;
    for (const lot of lots) {
      if (needed <= 0) break;
      const take = Math.min(lot.remainingCoins, needed);
      const cleanTake = floorToCoinStep(take);
      if (cleanTake <= 0) continue;

      const dec = await tx.kickCoinLot.updateMany({
        where: {
          id: lot.id,
          status: 'USABLE',
          remainingCoins: { gte: cleanTake },
        },
        data: { remainingCoins: { decrement: cleanTake } },
      });
      if (dec.count === 0) continue;

      await tx.kickCoinReservation.create({
        data: {
          id: randomUUID(),
          userId: params.userId,
          orderId: params.orderId,
          lotId: lot.id,
          coins: cleanTake,
          status: params.commitImmediately ? 'COMMITTED' : 'RESERVED',
          previousLotExpiresAt: lot.expiresAt,
        },
      });
      needed -= cleanTake;
    }

    const actuallyUsed = calc.maxUsableCoins - needed;
    if (actuallyUsed <= 0) {
      return { coinsUsed: 0, discountPaise: 0 };
    }

    const updatedBalances = await this.syncWalletCache(tx, params.userId);
    await this.writeLedgerOnce(tx, {
      eventKey: params.commitImmediately
        ? `order_use:${params.orderId}`
        : `order_reserve:${params.orderId}`,
      userId: params.userId,
      orderId: params.orderId,
      type: params.commitImmediately ? 'USED' : 'RESERVED',
      coinsDelta: -actuallyUsed,
      balanceAfter: updatedBalances.usable,
      note: `Used ${actuallyUsed} KickCoins (₹${coinsToRupees(actuallyUsed)}) on order`,
      actorType: 'CUSTOMER',
      actorId: params.userId,
    });

    return {
      coinsUsed: actuallyUsed,
      discountPaise: coinsToPaise(actuallyUsed),
    };
  }

  async commitReservedCoinsForOrder(tx: Prisma.TransactionClient, orderId: string, userId: string) {
    const reserved = await tx.kickCoinReservation.findMany({
      where: { orderId, status: 'RESERVED' },
    });
    if (reserved.length === 0) return 0;

    let total = 0;
    for (const r of reserved) {
      const claim = await tx.kickCoinReservation.updateMany({
        where: { id: r.id, status: 'RESERVED' },
        data: { status: 'COMMITTED' },
      });
      if (claim.count > 0) total += r.coins;
    }
    if (total > 0) {
      const balances = await this.syncWalletCache(tx, userId);
      await this.writeLedgerOnce(tx, {
        eventKey: `order_use:${orderId}`,
        userId,
        orderId,
        type: 'USED',
        coinsDelta: -total,
        balanceAfter: balances.usable,
        note: `Confirmed ${total} KickCoins used on order`,
      });
    }
    return total;
  }

  /**
   * Releases reserved OR returns committed coins back to their original lots
   * (keeping old expiry with at least `returnedCoinMinDays`, default 7 days).
   * Strictly idempotent per reservation row.
   */
  async returnUsedCoinsForOrder(
    tx: Prisma.TransactionClient,
    orderId: string,
    userId: string,
    params: {
      reason: string;
      eventSuffix?: string;
      coinsLimit?: number;
      now?: Date;
    },
  ): Promise<number> {
    const now = params.now ?? new Date();
    const settings = await this.getSettings(tx);
    await this.ensureAndLockWallet(tx, userId);

    const rows = await tx.kickCoinReservation.findMany({
      where: { orderId, status: { in: ['RESERVED', 'COMMITTED'] } },
      orderBy: [{ previousLotExpiresAt: 'desc' }, { createdAt: 'desc' }],
    });
    if (rows.length === 0) return 0;

    let remainingLimit =
      params.coinsLimit !== undefined ? floorToCoinStep(params.coinsLimit) : Number.MAX_SAFE_INTEGER;
    let totalReturned = 0;

    for (const r of rows) {
      if (remainingLimit <= 0) break;
      const toReturn = Math.min(r.coins, remainingLimit);
      const cleanReturn = floorToCoinStep(toReturn);
      if (cleanReturn <= 0) continue;

      if (cleanReturn === r.coins) {
        const claim = await tx.kickCoinReservation.updateMany({
          where: { id: r.id, status: r.status },
          data: { status: 'RETURNED' },
        });
        if (claim.count === 0) continue;
      } else {
        const claim = await tx.kickCoinReservation.updateMany({
          where: { id: r.id, status: r.status, coins: r.coins },
          data: { coins: r.coins - cleanReturn },
        });
        if (claim.count === 0) continue;
      }

      const restoredExpiry = computeReturnedCoinExpiry(
        r.previousLotExpiresAt,
        settings.returnedCoinMinDays,
        now,
      );

      // Restore to the original lot when possible without exceeding originalCoins
      const lot = await tx.kickCoinLot.findUnique({ where: { id: r.lotId } });
      if (lot && lot.remainingCoins + cleanReturn <= lot.originalCoins) {
        await tx.kickCoinLot.update({
          where: { id: lot.id },
          data: {
            remainingCoins: { increment: cleanReturn },
            status: 'USABLE',
            expiresAt: restoredExpiry,
          },
        });
      } else {
        await tx.kickCoinLot.create({
          data: {
            id: randomUUID(),
            userId,
            orderId,
            source: 'RETURNED_COINS',
            status: 'USABLE',
            originalCoins: cleanReturn,
            remainingCoins: cleanReturn,
            usableAt: now,
            expiresAt: restoredExpiry,
          },
        });
      }

      totalReturned += cleanReturn;
      remainingLimit -= cleanReturn;
    }

    if (totalReturned > 0) {
      const balances = await this.syncWalletCache(tx, userId);
      await this.writeLedgerOnce(tx, {
        eventKey: `order_coins_return:${orderId}:${params.eventSuffix || 'full'}`,
        userId,
        orderId,
        type: 'RETURNED_TO_WALLET',
        coinsDelta: totalReturned,
        balanceAfter: balances.usable,
        note: `${totalReturned} KickCoins returned (${params.reason})`,
      });
    }

    return totalReturned;
  }

  // ──────────────────────────────────────────────────────────────
  // Order lifecycle hooks: DELIVERED, CANCEL / RTO, Partial Return
  // ──────────────────────────────────────────────────────────────

  async handleOrderDelivered(
    tx: Prisma.TransactionClient,
    params: { orderId: string; userId: string; deliveredAt?: Date; now?: Date },
  ) {
    const now = params.now ?? new Date();
    const deliveredAt = params.deliveredAt ?? now;
    const settings = await this.getSettings(tx);
    const returnWindowDays = await this.getReturnWindowDays(tx);
    const usableAt = addDays(deliveredAt, returnWindowDays);

    await this.ensureAndLockWallet(tx, params.userId);

    // Clear 30-day cancel-and-reorder anti-cheat cap after any delivered order
    await tx.kickCoinWallet.update({
      where: { userId: params.userId },
      data: { antiCheatMaxCoins: null, antiCheatExpiresAt: null },
    });

    // Move PENDING lots from this order to LOCKED (or USABLE if window already passed)
    const pendingLots = await tx.kickCoinLot.findMany({
      where: { orderId: params.orderId, status: 'PENDING', remainingCoins: { gt: 0 } },
    });
    for (const lot of pendingLots) {
      const immediateUsable = now.getTime() >= usableAt.getTime();
      const nextStatus = immediateUsable ? 'USABLE' : 'LOCKED';
      const expiresAt = immediateUsable ? addDays(now, settings.coinExpiryDays) : null;
      const claim = await tx.kickCoinLot.updateMany({
        where: { id: lot.id, status: 'PENDING' },
        data: { status: nextStatus, deliveredAt, usableAt, expiresAt },
      });
      if (claim.count > 0) {
        await this.writeLedgerOnce(tx, {
          eventKey: `lot_delivered:${lot.id}`,
          userId: params.userId,
          orderId: params.orderId,
          scratchCardId: lot.scratchCardId,
          lotId: lot.id,
          type: immediateUsable ? 'UNLOCKED' : 'LOCKED',
          coinsDelta: 0,
          note: immediateUsable
            ? 'KickCoins added and ready to use'
            : `KickCoins added; ready to use after ${returnWindowDays}-day return window`,
        });
      }
    }

    await this.syncWalletCache(tx, params.userId);
  }

  async handleOrderCancelledOrRto(
    tx: Prisma.TransactionClient,
    params: {
      orderId: string;
      userId: string;
      reason: string;
      isCustomerCancelled: boolean;
      now?: Date;
    },
  ) {
    const now = params.now ?? new Date();
    const settings = await this.getSettings(tx);
    await this.ensureAndLockWallet(tx, params.userId);

    // 1. Return any reserved/committed coins used on this order (once)
    await this.returnUsedCoinsForOrder(tx, params.orderId, params.userId, {
      reason: params.reason,
      eventSuffix: 'cancel',
      now,
    });

    // 2. Revoke scratch card & its earned coins (once)
    const card = await tx.kickCoinScratchCard.findUnique({
      where: { orderId: params.orderId },
      include: { lot: true },
    });
    if (card && card.status !== 'REVOKED') {
      const wasScratched = card.status === 'SCRATCHED';
      const revoked = await tx.kickCoinScratchCard.updateMany({
        where: { id: card.id, status: { not: 'REVOKED' } },
        data: { status: 'REVOKED', revokedAt: now, revokedReason: params.reason },
      });
      if (revoked.count > 0) {
        // Anti-cheat: customer scratched, then customer cancelled (NOT KickAt cancelled)
        if (wasScratched && params.isCustomerCancelled && settings.antiCheatWindowDays > 0) {
          const wallet = await tx.kickCoinWallet.findUnique({ where: { userId: params.userId } });
          const nextCap =
            wallet?.antiCheatMaxCoins !== null &&
            wallet?.antiCheatMaxCoins !== undefined &&
            wallet?.antiCheatExpiresAt &&
            new Date(wallet.antiCheatExpiresAt).getTime() > now.getTime()
              ? Math.min(wallet.antiCheatMaxCoins, card.coinsAmount)
              : card.coinsAmount;
          await tx.kickCoinWallet.update({
            where: { userId: params.userId },
            data: {
              antiCheatMaxCoins: nextCap,
              antiCheatExpiresAt: addDays(now, settings.antiCheatWindowDays),
            },
          });
        }

        if (card.lot && card.lot.status !== 'REVOKED' && card.lot.remainingCoins > 0) {
          const removeAmt = card.lot.remainingCoins;
          await tx.kickCoinLot.update({
            where: { id: card.lot.id },
            data: { status: 'REVOKED', remainingCoins: 0, revokedAt: now },
          });
          await this.writeLedgerOnce(tx, {
            eventKey: `lot_revoke:${card.lot.id}`,
            userId: params.userId,
            orderId: params.orderId,
            scratchCardId: card.id,
            lotId: card.lot.id,
            type: 'REVOKED',
            coinsDelta: -removeAmt,
            note: `Coins removed (${params.reason})`,
          });
        }
      }
    }

    await this.syncWalletCache(tx, params.userId);
  }

  /**
   * Handles full or partial return settlement after QC PASSED:
   *  - Returns proportional share of coins used (multiples of 10, >= 7 days expiry)
   *  - Full return: revokes earned scratch card / lot
   *  - Partial return: if remaining order amount falls into a lower range, reduces
   *    card / lot coins to that range's maximum.
   */
  async handleReturnSettled(
    tx: Prisma.TransactionClient,
    params: {
      orderId: string;
      returnId: string;
      userId: string;
      coinsUsedTotal: number;
      orderAmountPaise: number;
      returnedItemsAmountPaise: number;
      remainingOrderAmountPaise: number;
      isFullReturn: boolean;
      now?: Date;
    },
  ) {
    const now = params.now ?? new Date();
    const settings = await this.getSettings(tx);
    await this.ensureAndLockWallet(tx, params.userId);

    // 1. Return proportional share of used coins
    const returnedAgg = await tx.kickCoinLedger.findMany({
      where: { orderId: params.orderId, type: 'RETURNED_TO_WALLET' },
      select: { coinsDelta: true },
    });
    const alreadyReturned = returnedAgg.reduce((a, r) => a + Math.max(0, r.coinsDelta), 0);
    const shareCoins = calculatePartialReturnCoinShare({
      coinsUsedTotal: params.coinsUsedTotal,
      coinsAlreadyReturned: alreadyReturned,
      orderAmountPaise: params.orderAmountPaise,
      returnedItemsAmountPaise: params.returnedItemsAmountPaise,
      isFullReturn: params.isFullReturn,
    });

    if (shareCoins > 0) {
      await this.returnUsedCoinsForOrder(tx, params.orderId, params.userId, {
        reason: params.isFullReturn ? 'Full return approved' : 'Partial return approved',
        eventSuffix: `ret:${params.returnId}`,
        coinsLimit: shareCoins,
        now,
      });
    }

    // 2. Adjust or revoke earned scratch card / lot
    const card = await tx.kickCoinScratchCard.findUnique({
      where: { orderId: params.orderId },
      include: { lot: true },
    });

    if (card && card.status !== 'REVOKED') {
      if (params.isFullReturn || params.remainingOrderAmountPaise <= 0) {
        await tx.kickCoinScratchCard.update({
          where: { id: card.id },
          data: { status: 'REVOKED', revokedAt: now, revokedReason: 'Full return approved' },
        });
        if (card.lot && card.lot.status !== 'REVOKED' && card.lot.remainingCoins > 0) {
          const rem = card.lot.remainingCoins;
          await tx.kickCoinLot.update({
            where: { id: card.lot.id },
            data: { status: 'REVOKED', remainingCoins: 0, revokedAt: now },
          });
          await this.writeLedgerOnce(tx, {
            eventKey: `lot_revoke_ret:${params.returnId}`,
            userId: params.userId,
            orderId: params.orderId,
            scratchCardId: card.id,
            lotId: card.lot.id,
            type: 'REVOKED',
            coinsDelta: -rem,
            note: 'Coins removed after full return',
          });
        }
      } else {
        const newTier = findTierForOrderAmount(params.remainingOrderAmountPaise, settings.tiers);
        const newMax = newTier ? newTier.maxCoins : 0;
        const nextCoins = Math.min(card.coinsAmount, newMax);
        const drop = card.coinsAmount - nextCoins;

        if (drop > 0 || newMax < card.currentMaxCoins) {
          await tx.kickCoinScratchCard.update({
            where: { id: card.id },
            data: { currentMaxCoins: newMax, coinsAmount: nextCoins },
          });
        }
        if (drop > 0 && card.lot && card.lot.status !== 'REVOKED') {
          const lotDrop = Math.min(card.lot.remainingCoins, drop);
          await tx.kickCoinLot.update({
            where: { id: card.lot.id },
            data: {
              originalCoins: Math.max(0, card.lot.originalCoins - drop),
              remainingCoins: Math.max(0, card.lot.remainingCoins - lotDrop),
              ...(card.lot.remainingCoins - lotDrop <= 0 ? { status: 'REVOKED', revokedAt: now } : {}),
            },
          });
          if (lotDrop > 0) {
            await this.writeLedgerOnce(tx, {
              eventKey: `lot_partial_adj:${params.returnId}`,
              userId: params.userId,
              orderId: params.orderId,
              scratchCardId: card.id,
              lotId: card.lot.id,
              type: 'PARTIAL_ADJUST',
              coinsDelta: -lotDrop,
              note: `Adjusted after partial return (remaining order range max ${newMax} coins)`,
            });
          }
        }
      }
    }

    await this.syncWalletCache(tx, params.userId);
    return { returnedUsedCoins: shareCoins };
  }

  // ──────────────────────────────────────────────────────────────
  // Admin: Customer view, manual adjustment, and report
  // ──────────────────────────────────────────────────────────────

  async adminGetCustomerKickCoins(userId: string, now = new Date()) {
    const [summary, cards, history] = await Promise.all([
      this.getSummary(userId, now),
      this.getCards(userId, now),
      this.getHistory(userId, { page: 1, limit: 50 }),
    ]);
    return { summary, cards, history: history.items };
  }

  async adminAdjustCoins(
    userId: string,
    adminId: string,
    coinsDelta: number,
    reason: string,
    now = new Date(),
  ) {
    const cleanReason = reason?.trim();
    if (!cleanReason || cleanReason.length < 3) {
      throw new BadRequestException('A reason is required for manual coin adjustments.');
    }
    if (!Number.isInteger(coinsDelta) || coinsDelta === 0 || coinsDelta % 10 !== 0) {
      throw new BadRequestException('Coin adjustment must be a non-zero multiple of 10.');
    }

    return this.prisma.$transaction(async (tx) => {
      const user = await tx.user.findUnique({ where: { id: userId }, select: { id: true } });
      if (!user) throw new NotFoundException('Customer not found.');

      const settings = await this.getSettings(tx);
      await this.ensureAndLockWallet(tx, userId);
      const balances = await this.settleUserState(tx, userId, now);

      if (coinsDelta > 0) {
        const lot = await tx.kickCoinLot.create({
          data: {
            id: randomUUID(),
            userId,
            source: 'ADMIN_ADJUST',
            status: 'USABLE',
            originalCoins: coinsDelta,
            remainingCoins: coinsDelta,
            usableAt: now,
            expiresAt: addDays(now, settings.coinExpiryDays),
          },
        });
        const nextBalances = await this.syncWalletCache(tx, userId);
        await this.writeLedgerOnce(tx, {
          eventKey: `admin_adj:${randomUUID()}`,
          userId,
          lotId: lot.id,
          type: 'ADMIN_ADD',
          coinsDelta,
          balanceAfter: nextBalances.usable,
          note: cleanReason,
          actorType: 'ADMIN',
          actorId: adminId,
        });
        await tx.auditLog.create({
          data: {
            action: 'KICKCOINS_ADMIN_ADD',
            entity: 'kick_coin_wallets',
            entityId: userId,
            oldData: { usableCoins: balances.usable },
            newData: { usableCoins: nextBalances.usable, coinsDelta, reason: cleanReason, adminId },
          },
        });
        return nextBalances;
      }

      // Removal: deduct FIFO from USABLE lots, never below zero
      const toRemove = Math.abs(coinsDelta);
      if (toRemove > balances.usable) {
        throw new BadRequestException(
          `Cannot remove ${toRemove} KickCoins; customer only has ${balances.usable} usable KickCoins.`,
        );
      }

      const lots = await tx.kickCoinLot.findMany({
        where: { userId, status: 'USABLE', remainingCoins: { gt: 0 } },
        orderBy: [{ expiresAt: 'asc' }, { createdAt: 'asc' }],
      });
      let remaining = toRemove;
      for (const lot of lots) {
        if (remaining <= 0) break;
        const take = Math.min(lot.remainingCoins, remaining);
        await tx.kickCoinLot.update({
          where: { id: lot.id },
          data: { remainingCoins: { decrement: take } },
        });
        remaining -= take;
      }

      const nextBalances = await this.syncWalletCache(tx, userId);
      await this.writeLedgerOnce(tx, {
        eventKey: `admin_adj:${randomUUID()}`,
        userId,
        type: 'ADMIN_REMOVE',
        coinsDelta,
        balanceAfter: nextBalances.usable,
        note: cleanReason,
        actorType: 'ADMIN',
        actorId: adminId,
      });
      await tx.auditLog.create({
        data: {
          action: 'KICKCOINS_ADMIN_REMOVE',
          entity: 'kick_coin_wallets',
          entityId: userId,
          oldData: { usableCoins: balances.usable },
          newData: { usableCoins: nextBalances.usable, coinsDelta, reason: cleanReason, adminId },
        },
      });
      return nextBalances;
    });
  }

  async getAdminReport() {
    const [settings, lotGroups, expiredCardsCount, unscratchedCardsCount] = await Promise.all([
      this.getSettings(),
      this.prisma.kickCoinLot.groupBy({
        by: ['status'],
        _sum: { originalCoins: true, remainingCoins: true },
        _count: { _all: true },
      }),
      this.prisma.kickCoinScratchCard.count({ where: { status: 'EXPIRED' } }),
      this.prisma.kickCoinScratchCard.count({ where: { status: 'UNSCRATCHED' } }),
    ]);

    const usedAgg = await this.prisma.kickCoinReservation.aggregate({
      where: { status: 'COMMITTED' },
      _sum: { coins: true },
    });

    const sumBy = (status: string, field: 'originalCoins' | 'remainingCoins') =>
      lotGroups.find((g) => g.status === status)?._sum?.[field] ?? 0;

    const totalGiven = lotGroups
      .filter((g) => g.status !== 'REVOKED')
      .reduce((acc, g) => acc + (g._sum?.originalCoins ?? 0), 0);
    const pendingCoins = sumBy('PENDING', 'remainingCoins');
    const lockedCoins = sumBy('LOCKED', 'remainingCoins');
    const usableCoins = sumBy('USABLE', 'remainingCoins');
    const expiredCoins = sumBy('EXPIRED', 'originalCoins');
    const revokedCoins = sumBy('REVOKED', 'originalCoins');
    const usedCoins = usedAgg._sum?.coins ?? 0;

    return {
      enabled: settings.enabled,
      totalGivenCoins: totalGiven,
      totalGivenRupees: coinsToRupees(totalGiven),
      pendingCoins,
      pendingRupees: coinsToRupees(pendingCoins),
      lockedCoins,
      lockedRupees: coinsToRupees(lockedCoins),
      usableCoins,
      usableRupees: coinsToRupees(usableCoins),
      usedCoins,
      usedRupees: coinsToRupees(usedCoins),
      expiredCoins,
      expiredRupees: coinsToRupees(expiredCoins),
      revokedCoins,
      revokedRupees: coinsToRupees(revokedCoins),
      liabilityRupees: coinsToRupees(pendingCoins + lockedCoins + usableCoins),
      unscratchedCardsCount,
      expiredCardsCount,
    };
  }

  /** Helper for background cron safety sweep across due wallets. */
  async runSafetySweep(now = new Date()) {
    const [dueCardUsers, dueUnlockUsers, dueExpireUsers] = await Promise.all([
      this.prisma.kickCoinScratchCard.findMany({
        where: { status: 'UNSCRATCHED', expiresAt: { lte: now } },
        select: { userId: true },
        distinct: ['userId'],
        take: 100,
      }),
      this.prisma.kickCoinLot.findMany({
        where: { status: 'LOCKED', usableAt: { lte: now } },
        select: { userId: true },
        distinct: ['userId'],
        take: 100,
      }),
      this.prisma.kickCoinLot.findMany({
        where: { status: 'USABLE', expiresAt: { lte: now } },
        select: { userId: true },
        distinct: ['userId'],
        take: 100,
      }),
    ]);

    const userIds = Array.from(
      new Set([
        ...dueCardUsers.map((x) => x.userId),
        ...dueUnlockUsers.map((x) => x.userId),
        ...dueExpireUsers.map((x) => x.userId),
      ]),
    );

    for (const userId of userIds) {
      await this.prisma
        .$transaction((tx) => this.settleUserState(tx, userId, now))
        .catch((err: any) =>
          this.logger.warn(`KickCoins sweep skipped for user ${userId}: ${err?.message}`),
        );
    }

    return { processedUsers: userIds.length };
  }
}

