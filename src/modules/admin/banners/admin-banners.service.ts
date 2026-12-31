import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { PrismaService } from '../../../prisma/prisma.service';
import { AuditService } from '../../../common/services/audit.service';
import { SiteRefreshService } from '../../../common/services/site-refresh.service';
import { parseIstDateInput } from '../../coupons/coupons-rules.util';
import {
  buildCouponOfferCopy,
  computeBannerStatus,
  isCouponLiveForBanner,
  isSafeBannerLink,
} from './banner-rules.util';
import {
  CreateBannerDto,
  ReorderBannersDto,
  ToggleBannerDto,
  UpdateBannerDto,
} from './dto/banners.dto';

export const MAX_ACTIVE_BANNERS = 5;

function assertBannerPermission(admin?: { permissions?: string[] }) {
  const perms = admin?.permissions;
  if (!perms || perms.length === 0) return;
  const allowed = perms.some((p) => {
    const up = String(p).toUpperCase();
    return up === 'ALL' || up === 'BANNERS' || up === 'MARKETING';
  });
  if (!allowed) {
    throw new ForbiddenException('You do not have permission to manage banners.');
  }
}

@Injectable()
export class AdminBannersService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly auditService: AuditService,
    @Optional() private readonly siteRefresh?: SiteRefreshService,
  ) {}

  private serializeForAdmin(banner: any, now: Date = new Date()) {
    const status = computeBannerStatus(banner, now);
    const coupon = banner.coupon || null;
    const couponCopy = coupon ? buildCouponOfferCopy(coupon) : null;
    const couponLive = banner.bannerKind === 'COUPON' ? isCouponLiveForBanner(coupon, now) : true;

    return {
      id: banner.id,
      internalName: banner.internalName || banner.title,
      title: banner.title,
      bannerKind: banner.bannerKind === 'COUPON' ? 'COUPON' : 'IMAGE',
      couponId: banner.couponId || null,
      coupon: coupon
        ? {
            id: coupon.id,
            code: coupon.code,
            title: coupon.title,
            type: coupon.type,
            value: Number(coupon.value),
            audience: coupon.audience,
            autoApply: Boolean(coupon.autoApply),
            showInList: Boolean(coupon.showInList),
            isActive: Boolean(coupon.isActive),
            isArchived: Boolean(coupon.isArchived),
            live: couponLive,
            ...couponCopy,
          }
        : null,
      couponHiddenOrInactiveWarning: banner.bannerKind === 'COUPON' && !couponLive,
      theme: banner.theme || 'ORANGE',
      heading: banner.heading || '',
      subtext: banner.subtext || '',
      buttonText: banner.buttonText || '',
      imageUrl: banner.imageUrl || null,
      mobileImageUrl: banner.mobileImageUrl || null,
      mobileImageMissing: banner.bannerKind === 'IMAGE' && !banner.mobileImageUrl,
      imageAlt: banner.imageAlt || '',
      textAlign: banner.textAlign || 'LEFT',
      textTone: banner.textTone || 'LIGHT',
      imageOnly: Boolean(banner.imageOnly),
      linkUrl: banner.linkUrl || '/shop',
      order: Number(banner.order || 0),
      isActive: Boolean(banner.isActive),
      startsAt: banner.startsAt ? new Date(banner.startsAt).toISOString() : null,
      endsAt: banner.endsAt ? new Date(banner.endsAt).toISOString() : null,
      status,
      createdAt: banner.createdAt ? new Date(banner.createdAt).toISOString() : null,
      updatedAt: banner.updatedAt ? new Date(banner.updatedAt).toISOString() : null,
    };
  }

  private async logAudit(
    admin: any,
    action: string,
    entityId: string,
    oldData: any,
    newData: any,
  ) {
    // audit_logs.userId FK references users(id), NOT admins(id).
    await this.auditService.log({
      userId: undefined,
      action,
      entity: 'BANNER',
      entityId,
      oldData,
      newData: {
        ...newData,
        adminId: admin?.id ?? null,
        adminEmail: admin?.email ?? null,
        adminName: admin?.name ?? null,
      },
    });
  }

  private async enforceMaxActive(excludeId?: string) {
    const activeCount = await this.prisma.banner.count({
      where: {
        isActive: true,
        ...(excludeId ? { id: { not: excludeId } } : {}),
      },
    });
    if (activeCount >= MAX_ACTIVE_BANNERS) {
      throw new ConflictException(
        `Maximum ${MAX_ACTIVE_BANNERS} active banners allowed. Turn one off before enabling another.`,
      );
    }
  }

  private async validateAndBuildData(
    dto: CreateBannerDto | UpdateBannerDto,
    existing?: any,
  ) {
    const bannerKind = (dto.bannerKind ?? existing?.bannerKind ?? 'IMAGE') as 'COUPON' | 'IMAGE';
    const internalName = (dto.internalName ?? existing?.internalName ?? existing?.title ?? '').trim();
    if (!internalName || internalName.length < 2) {
      throw new BadRequestException('Internal name is required.');
    }

    const linkUrlRaw = dto.linkUrl !== undefined ? dto.linkUrl : existing?.linkUrl;
    const linkUrl = linkUrlRaw ? String(linkUrlRaw).trim() : '/shop';
    if (!isSafeBannerLink(linkUrl)) {
      throw new BadRequestException(
        'Link must be a KickAt page (starting with /) or a safe https:// URL.',
      );
    }

    const startsAt =
      dto.startsAt !== undefined
        ? parseIstDateInput(dto.startsAt, false)
        : existing?.startsAt
          ? new Date(existing.startsAt)
          : null;
    const endsAt =
      dto.endsAt !== undefined
        ? parseIstDateInput(dto.endsAt, true)
        : existing?.endsAt
          ? new Date(existing.endsAt)
          : null;

    if (!startsAt || !endsAt) {
      throw new BadRequestException('Both start date and end date (IST) are required.');
    }
    if (endsAt.getTime() <= startsAt.getTime()) {
      throw new BadRequestException('End date must be after start date.');
    }

    const imageUrl = dto.imageUrl !== undefined ? dto.imageUrl?.trim() || null : existing?.imageUrl || null;
    const mobileImageUrl =
      dto.mobileImageUrl !== undefined
        ? dto.mobileImageUrl?.trim() || null
        : existing?.mobileImageUrl || null;
    if (imageUrl && !isSafeBannerLink(imageUrl)) {
      throw new BadRequestException('Image URL must be an https:// URL or relative / path.');
    }
    if (mobileImageUrl && !isSafeBannerLink(mobileImageUrl)) {
      throw new BadRequestException('Mobile image URL must be an https:// URL or relative / path.');
    }
    const imageAlt =
      dto.imageAlt !== undefined ? dto.imageAlt?.trim() || null : existing?.imageAlt || null;

    let couponId: string | null = null;
    if (bannerKind === 'COUPON') {
      couponId = dto.couponId !== undefined ? dto.couponId || null : existing?.couponId || null;
      if (!couponId) {
        throw new BadRequestException('Please select a coupon for a Coupon Banner.');
      }
      const coupon = await this.prisma.coupon.findUnique({ where: { id: couponId } });
      if (!coupon || coupon.isArchived) {
        throw new BadRequestException('Selected coupon was not found or is archived.');
      }
    } else {
      if (!imageUrl) {
        throw new BadRequestException('Desktop image (1920×640px, 3:1) is required for an Image Banner.');
      }
      // Both images are required for new image banners.
      // Existing legacy banners missing mobileImageUrl stay editable so admin sees "Mobile image missing".
      const hadMissingMobile = Boolean(existing && !existing.mobileImageUrl);
      if (!mobileImageUrl && (!existing || !hadMissingMobile)) {
        throw new BadRequestException('Mobile image (1080×810px, 4:3) is required for an Image Banner.');
      }
      if (!imageAlt || imageAlt.length < 2) {
        throw new BadRequestException('Image description (alt text) is required.');
      }
    }

    const isActive = dto.isActive ?? existing?.isActive ?? false;
    if (isActive && !existing?.isActive) {
      await this.enforceMaxActive(existing?.id);
    }

    return {
      title: internalName,
      internalName,
      bannerKind,
      couponId,
      theme: dto.theme ?? existing?.theme ?? 'ORANGE',
      heading: dto.heading !== undefined ? dto.heading?.trim() || null : existing?.heading || null,
      subtext: dto.subtext !== undefined ? dto.subtext?.trim() || null : existing?.subtext || null,
      buttonText:
        dto.buttonText !== undefined ? dto.buttonText?.trim() || null : existing?.buttonText || null,
      imageUrl: imageUrl || mobileImageUrl,
      mobileImageUrl: bannerKind === 'IMAGE' && imageUrl ? mobileImageUrl : null,
      imageAlt: imageAlt || internalName,
      textAlign: dto.textAlign ?? existing?.textAlign ?? 'LEFT',
      textTone: dto.textTone ?? existing?.textTone ?? 'LIGHT',
      imageOnly: bannerKind === 'IMAGE' ? Boolean(dto.imageOnly ?? existing?.imageOnly ?? false) : false,
      linkUrl,
      type: 'HOMEPAGE',
      startsAt,
      endsAt,
      order: dto.order !== undefined ? dto.order : existing?.order ?? 0,
      isActive: Boolean(isActive),
    };
  }

  async list(admin: any) {
    assertBannerPermission(admin);
    const banners = await this.prisma.banner.findMany({
      include: { coupon: true },
      orderBy: [{ order: 'asc' }, { createdAt: 'desc' }],
    });
    const now = new Date();
    const activeCount = banners.filter((b) => b.isActive).length;
    return {
      success: true,
      data: banners.map((b) => this.serializeForAdmin(b, now)),
      meta: {
        activeCount,
        maxActive: MAX_ACTIVE_BANNERS,
      },
    };
  }

  async getOne(admin: any, id: string) {
    assertBannerPermission(admin);
    const banner = await this.prisma.banner.findUnique({
      where: { id },
      include: { coupon: true },
    });
    if (!banner) throw new NotFoundException('Banner not found.');
    return { success: true, data: this.serializeForAdmin(banner) };
  }

  async create(admin: any, dto: CreateBannerDto) {
    assertBannerPermission(admin);
    const data = await this.validateAndBuildData(dto);
    const maxOrderAgg = await this.prisma.banner.aggregate({ _max: { order: true } });
    const nextOrder = dto.order !== undefined ? dto.order : Number(maxOrderAgg._max.order ?? -1) + 1;

    const created = await this.prisma.banner.create({
      data: { ...data, order: nextOrder },
      include: { coupon: true },
    });
    await this.logAudit(admin, 'BANNER_CREATED', created.id, null, data);
    this.siteRefresh?.bannersChanged();
    return {
      success: true,
      message: `Banner "${created.internalName || created.title}" created.`,
      data: this.serializeForAdmin(created),
    };
  }

  async update(admin: any, id: string, dto: UpdateBannerDto) {
    assertBannerPermission(admin);
    const existing = await this.prisma.banner.findUnique({ where: { id } });
    if (!existing) throw new NotFoundException('Banner not found.');

    const data = await this.validateAndBuildData(dto, existing);
    const updated = await this.prisma.banner.update({
      where: { id },
      data,
      include: { coupon: true },
    });
    await this.logAudit(admin, 'BANNER_UPDATED', id, existing, data);
    this.siteRefresh?.bannersChanged();
    return {
      success: true,
      message: `Banner "${updated.internalName || updated.title}" updated.`,
      data: this.serializeForAdmin(updated),
    };
  }

  async duplicate(admin: any, id: string) {
    assertBannerPermission(admin);
    const existing = await this.prisma.banner.findUnique({ where: { id } });
    if (!existing) throw new NotFoundException('Banner not found.');

    const maxOrderAgg = await this.prisma.banner.aggregate({ _max: { order: true } });
    const nextOrder = Number(maxOrderAgg._max.order ?? -1) + 1;
    const copyName = `${existing.internalName || existing.title} (Copy)`.slice(0, 120);

    const created = await this.prisma.banner.create({
      data: {
        title: copyName,
        internalName: copyName,
        bannerKind: existing.bannerKind,
        couponId: existing.couponId,
        theme: existing.theme,
        heading: existing.heading,
        subtext: existing.subtext,
        buttonText: existing.buttonText,
        imageUrl: existing.imageUrl,
        mobileImageUrl: existing.mobileImageUrl,
        imageAlt: existing.imageAlt,
        textAlign: existing.textAlign,
        textTone: existing.textTone,
        imageOnly: existing.imageOnly,
        linkUrl: existing.linkUrl,
        type: 'HOMEPAGE',
        startsAt: existing.startsAt,
        endsAt: existing.endsAt,
        order: nextOrder,
        isActive: false, // duplicated banners start OFF safely
      },
      include: { coupon: true },
    });
    await this.logAudit(admin, 'BANNER_DUPLICATED', created.id, { sourceId: id }, { internalName: copyName });
    this.siteRefresh?.bannersChanged();
    return {
      success: true,
      message: `Duplicated as "${copyName}" (switched OFF).`,
      data: this.serializeForAdmin(created),
    };
  }

  async toggle(admin: any, id: string, dto: ToggleBannerDto) {
    assertBannerPermission(admin);
    const existing = await this.prisma.banner.findUnique({ where: { id } });
    if (!existing) throw new NotFoundException('Banner not found.');
    if (dto.isActive && !existing.isActive) {
      await this.enforceMaxActive(id);
    }

    const updated = await this.prisma.banner.update({
      where: { id },
      data: { isActive: dto.isActive },
      include: { coupon: true },
    });
    await this.logAudit(
      admin,
      'BANNER_TOGGLED',
      id,
      { isActive: existing.isActive },
      { isActive: dto.isActive },
    );
    this.siteRefresh?.bannersChanged();
    return {
      success: true,
      message: `Banner is now ${dto.isActive ? 'ON' : 'OFF'}.`,
      data: this.serializeForAdmin(updated),
    };
  }

  async reorder(admin: any, dto: ReorderBannersDto) {
    assertBannerPermission(admin);
    await this.prisma.$transaction(
      dto.ids.map((id, idx) =>
        this.prisma.banner.updateMany({
          where: { id },
          data: { order: idx },
        }),
      ),
    );
    await this.logAudit(admin, 'BANNER_REORDERED', 'banners', null, { ids: dto.ids });
    this.siteRefresh?.bannersChanged();
    return { success: true, message: 'Banner order updated.' };
  }

  async remove(admin: any, id: string) {
    assertBannerPermission(admin);
    const existing = await this.prisma.banner.findUnique({ where: { id } });
    if (!existing) throw new NotFoundException('Banner not found.');
    await this.prisma.banner.delete({ where: { id } });
    await this.logAudit(admin, 'BANNER_DELETED', id, existing, { deleted: true });
    this.siteRefresh?.bannersChanged();
    return { success: true, message: 'Banner deleted.' };
  }
}
