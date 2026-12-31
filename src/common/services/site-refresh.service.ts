import { Injectable, Logger, OnModuleDestroy } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { PrismaService } from '../../prisma/prisma.service';
import { CacheKeys } from '../redis/cache-keys';
import { RedisService } from '../redis/redis.service';

export interface ChangedProduct {
  id: string;
  /** Pass the old slug and category as well when they may have changed */
  slug?: string | null;
  categoryId?: string | null;
}

/** Saves that follow each other within this time are sent to the website together */
const QUIET_MS = 2_000;
const MAX_WAIT_MS = 10_000;
const REQUEST_TIMEOUT_MS = 10_000;
const RETRY_AFTER_MS = [2_000, 10_000];
/** Covers a restart of the server */
const FIRST_LOOK_BACK_MS = 10 * 60_000;
/** Each check looks back further than the last one, for changes that took long to save */
const OVERLAP_MS = 60_000;

const WITH_CHANGE_TIMES = {
  id: true,
  slug: true,
  categoryId: true,
  updatedAt: true,
  variants: { select: { updatedAt: true } },
} as const;

function lastChange(product: {
  updatedAt: Date;
  variants: { updatedAt: Date }[];
}): number {
  return Math.max(
    ...[product, ...product.variants].map(({ updatedAt }) => updatedAt.getTime()),
  );
}

/**
 * Tells the website which of its ready-made pages are out of date. Nothing here ever
 * throws or is waited for, so a save works the same when the website cannot be reached.
 */
@Injectable()
export class SiteRefreshService implements OnModuleDestroy {
  private readonly logger = new Logger(SiteRefreshService.name);
  private readonly changedProducts = new Map<string, Set<ChangedProduct>>();
  /** The last change of each product that the website already knows about */
  private readonly sentChanges = new Map<string, number>();
  private readonly tags = new Set<string>();
  private readonly paths = new Set<string>();
  private timer?: NodeJS.Timeout;
  private waitingSince = 0;
  private lastCheck = new Date(Date.now() - FIRST_LOOK_BACK_MS);

  constructor(
    private readonly prisma: PrismaService,
    private readonly redis: RedisService,
  ) {}

  onModuleDestroy() {
    clearTimeout(this.timer);
  }

  productsChanged(products: ChangedProduct[]): void {
    for (const product of products) {
      const versions = this.changedProducts.get(product.id) ?? new Set();
      this.changedProducts.set(product.id, versions.add(product));
    }
    if (products.length > 0) this.schedule();
  }

  /** The category menu is part of every category page. */
  categoriesChanged(): void {
    this.tags.add('categories');
    this.schedule();
  }

  blogsChanged(slugs: (string | null | undefined)[] = []): void {
    this.tags.add('blogs');
    this.paths.add('/blogs');
    for (const slug of slugs) {
      if (!slug) continue;
      this.tags.add(`blog:${slug}`);
      this.paths.add(`/blogs/${slug}`);
    }
    this.schedule();
  }

  bannersChanged(): void {
    this.tags.add('home');
    this.tags.add('banners');
    this.paths.add('/');
    this.schedule();
  }

  /**
   * Orders, cancellations and returns change stock in many places. Looking for recent
   * changes finds them all without adding anything to the payment code.
   */
  @Cron(CronExpression.EVERY_MINUTE)
  async findChangedStock(): Promise<void> {
    if (!this.isSetUp()) return;
    const now = new Date();
    const since = new Date(this.lastCheck.getTime() - OVERLAP_MS);
    try {
      const changed = await this.prisma.product.findMany({
        where: {
          OR: [
            { updatedAt: { gte: since } },
            { variants: { some: { updatedAt: { gte: since } } } },
          ],
        },
        select: WITH_CHANGE_TIMES,
      });
      this.lastCheck = now;
      this.productsChanged(
        changed
          .filter((p) => this.sentChanges.get(p.id) !== lastChange(p))
          .map(({ id, slug, categoryId }) => ({ id, slug, categoryId })),
      );
    } catch (err: any) {
      this.logger.warn(`Could not look for changed products: ${err?.message}`);
    }
  }

  private isSetUp(): boolean {
    return Boolean(process.env.REVALIDATE_SECRET && this.siteUrl());
  }

  private siteUrl(): string | undefined {
    const url = process.env.FRONTEND_URL || process.env.CLIENT_URL;
    return url?.split(',')[0].trim().replace(/\/+$/, '');
  }

  private schedule(): void {
    const now = Date.now();
    this.waitingSince ||= now;
    const wait = Math.min(QUIET_MS, this.waitingSince + MAX_WAIT_MS - now);
    clearTimeout(this.timer);
    this.timer = setTimeout(() => void this.flush(), Math.max(0, wait));
    this.timer.unref();
  }

  /** Sends everything collected so far as one request. */
  async flush(): Promise<void> {
    clearTimeout(this.timer);
    this.waitingSince = 0;
    const products = [...this.changedProducts.values()].flatMap((v) => [...v]);
    const tags = new Set(this.tags);
    const paths = new Set(this.paths);
    this.changedProducts.clear();
    this.tags.clear();
    this.paths.clear();

    try {
      await this.redis.del(CacheKeys.catalog());
      if (tags.has('banners') || tags.has('home')) {
        await this.redis.del([
          CacheKeys.banners(),
          CacheKeys.homeFeed(),
          CacheKeys.homeFeed('DOG'),
          CacheKeys.homeFeed('CAT'),
          CacheKeys.homeFeed('BIRD'),
          CacheKeys.homeFeed('FISH'),
        ]);
      }
      if (products.length > 0) await this.addProductPages(products, tags, paths);
      if (tags.has('categories')) await this.addCategoryPages(paths);
      if (this.isSetUp() && tags.size > 0) {
        await this.send({ tags: [...tags], paths: [...paths] });
      }
    } catch (err: any) {
      this.logger.warn(
        `The website was not refreshed; its pages update within an hour: ${err?.message}`,
      );
    }
  }

  private async addProductPages(
    changed: ChangedProduct[],
    tags: Set<string>,
    paths: Set<string>,
  ): Promise<void> {
    const current = await this.prisma.product.findMany({
      where: { id: { in: changed.map((p) => p.id) } },
      select: WITH_CHANGE_TIMES,
    });
    for (const p of current) this.sentChanges.set(p.id, lastChange(p));
    const all = [...changed, ...current];
    const names = new Set(all.flatMap((p) => (p.slug ? [p.id, p.slug] : [p.id])));
    // The product may have been cached again, with its old stock, while it was being changed
    await this.redis.del([...names].map((name) => CacheKeys.productDetails(name)));

    for (const name of names) tags.add(`product:${name}`);
    for (const { id } of all) paths.add(`/product/${id}`);
    tags.add('home');
    paths.add('/');

    const categories = await this.prisma.category.findMany({
      where: { id: { in: [...new Set(all.flatMap((p) => p.categoryId || []))] } },
      select: { slug: true, parent: { select: { slug: true } } },
    });
    for (const { slug, parent } of categories) {
      tags.add(`category:${slug}`);
      if (parent) tags.add(`category:${parent.slug}`);
      paths.add(parent ? `/category/${parent.slug}/${slug}` : `/category/${slug}`);
    }
  }

  private async addCategoryPages(paths: Set<string>): Promise<void> {
    const categories = await this.prisma.category.findMany({
      select: { slug: true, parent: { select: { slug: true } } },
    });
    paths.add('/category');
    for (const { slug, parent } of categories) {
      paths.add(parent ? `/category/${parent.slug}/${slug}` : `/category/${slug}`);
    }
  }

  private async send(body: { tags: string[]; paths: string[] }): Promise<void> {
    for (let attempt = 0; ; attempt++) {
      try {
        const res = await fetch(`${this.siteUrl()}/api/revalidate`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${process.env.REVALIDATE_SECRET}`,
          },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        });
        if (!res.ok) throw new Error(`the website answered ${res.status}`);
        this.logger.log(`Website refresh sent: ${body.paths.length} pages`);
        return;
      } catch (err) {
        if (attempt >= RETRY_AFTER_MS.length) throw err;
        await new Promise((resolve) => setTimeout(resolve, RETRY_AFTER_MS[attempt]).unref());
      }
    }
  }
}
