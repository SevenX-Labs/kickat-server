import { BadRequestException, Injectable, Logger, UnauthorizedException } from "@nestjs/common";
import { PrismaService } from "../../../prisma/prisma.service";
import { Admin } from "@prisma/client";
import * as bcrypt from "bcrypt";
import { AdminChangePasswordDto } from "../auth/dto/admin-change-password.dto";
import {
  UpdateAllSettingsDto,
  UpdateDeliverySettingsDto,
  UpdateGeneralSettingsDto,
  UpdatePaymentSettingsDto,
  UpdateTaxSettingsDto,
  UpdateManufacturingSettingsDto,
} from "./dto/admin-settings.dto";

export const DEFAULT_MANUFACTURING_SETTINGS = {
  manufacturerName: "",
  manufacturerAddress: "",
  marketedBy: "",
  countryOfOrigin: "India",
  consumerCareEmail: "support@kickat.in",
  consumerCarePhone: "+91 82500 76618",
  qualityStandard: "",
  cinNumber: "",
  shelfLife: "24 Months from PKD",
};

export const DEFAULT_GENERAL_SETTINGS = {
  storeName: "Kickat",
  supportEmail: "support@kickat.in",
  supportPhone: "+91 82500 76618",
  maintenanceMode: false,
  socialLinks: {
    instagram: "",
    facebook: "",
    youtube: "",
    twitter: "",
    linkedin: "",
  },
};

export const DEFAULT_PAYMENT_SETTINGS = {
  razorpay: {
    enabled: true,
  },
  cod: {
    enabled: true,
    minOrderAmount: 0,
    maxOrderAmount: 50000,
    extraFeeEnabled: false,
    extraFee: 0,
  },
  upi: {
    enabled: true,
  },
  card: {
    enabled: true,
  },
  wallet: {
    enabled: true,
  },
  netbanking: {
    enabled: true,
  },
};

export const DEFAULT_TAX_SETTINGS = {
  gstEnabled: true,
  gstNumber: null,
  gstPercentage: 18,
  gstAppliesToDelivery: false,
  taxInclusive: true,
};

export const DEFAULT_DELIVERY_SETTINGS = {
  deliveryFeeEnabled: true,
  deliveryFee: 0,
  freeDeliveryThreshold: 499,
  estimatedDays: 3,
  courierDefault: "Delhivery",
  extraFeeEnabled: false,
  extraFeeName: null,
  extraFeeAmount: 0,
  isExtraFeeCompulsory: true,
  returnWindowDays: 7,
  autoPickupEnabled: true,
  autoPickupTime: "14:00",
  autoPickupSkipSunday: true,
};

@Injectable()
export class SettingsService {
  private readonly logger = new Logger(SettingsService.name);

  constructor(private readonly prisma: PrismaService) {}

  /**
   * Helper to retrieve raw setting group from database
   */
  async getRawSettingGroup(group: string, defaults: any) {
    const setting = await this.prisma.systemSetting.findUnique({
      where: { key: group },
    });

    if (!setting || !setting.value) {
      return { ...defaults };
    }

    const val = setting.value as any;
    return {
      ...defaults,
      ...val,
      ...(defaults.socialLinks && val.socialLinks && {
        socialLinks: { ...defaults.socialLinks, ...val.socialLinks },
      }),
      ...(defaults.cod && val.cod && {
        cod: { ...defaults.cod, ...val.cod },
      }),
      ...(defaults.razorpay && val.razorpay && {
        razorpay: { ...defaults.razorpay, ...val.razorpay },
      }),
    };
  }

  async getDeliverySettingsRaw() {
    return this.getRawSettingGroup("delivery", DEFAULT_DELIVERY_SETTINGS);
  }

  async getPaymentSettingsRaw() {
    return this.getRawSettingGroup("payment", DEFAULT_PAYMENT_SETTINGS);
  }

  async getTaxSettingsRaw() {
    return this.getRawSettingGroup("tax", DEFAULT_TAX_SETTINGS);
  }

  async getGeneralSettingsRaw() {
    return this.getRawSettingGroup("general", DEFAULT_GENERAL_SETTINGS);
  }

  /**
   * Helper to save raw setting group to database
   */
  private async saveRawSettingGroup(group: string, value: any) {
    const saved = await this.prisma.systemSetting.upsert({
      where: { key: group },
      update: {
        value,
        group,
        isSecret: false,
      },
      create: {
        key: group,
        group,
        value,
        isSecret: false,
      },
    });

    return saved.value;
  }

  /**
   * GET /api/v1/admin/settings
   * Returns consolidated view of the 4 settings groups
   */
  async getAllSettings() {
    const [general, payment, tax, delivery, manufacturing] = await Promise.all([
      this.getRawSettingGroup("general", DEFAULT_GENERAL_SETTINGS),
      this.getRawSettingGroup("payment", DEFAULT_PAYMENT_SETTINGS),
      this.getRawSettingGroup("tax", DEFAULT_TAX_SETTINGS),
      this.getRawSettingGroup("delivery", DEFAULT_DELIVERY_SETTINGS),
      this.getRawSettingGroup("manufacturing", DEFAULT_MANUFACTURING_SETTINGS),
    ]);

    return {
      success: true,
      data: {
        general,
        payment,
        tax,
        delivery,
      },
    };
  }

  /**
   * PATCH /api/v1/admin/settings
   * Bulk update across settings groups
   */
  async updateAllSettings(dto: UpdateAllSettingsDto) {
    const updates: Promise<any>[] = [];

    if (dto.general) updates.push(this.updateGeneralSettings(dto.general));
    if (dto.payment) updates.push(this.updatePaymentSettings(dto.payment));
    if (dto.tax) updates.push(this.updateTaxSettings(dto.tax));
    if (dto.delivery) updates.push(this.updateDeliverySettings(dto.delivery));

    await Promise.all(updates);

    return this.getAllSettings();
  }

  /**
   * POST /api/v1/admin/settings/change-password
   * Authenticated Admin Password Reset within Settings
   */
  async changePassword(admin: Admin, dto: AdminChangePasswordDto) {
    if (dto.newPassword !== dto.confirmPassword) {
      throw new BadRequestException("passwords do not match");
    }

    if (dto.currentPassword === dto.newPassword) {
      throw new BadRequestException(
        "New password must be different from current password"
      );
    }

    const isCurrentValid = await bcrypt.compare(
      dto.currentPassword,
      admin.password
    );

    if (!isCurrentValid) {
      throw new UnauthorizedException("wrong current password");
    }

    const hashedPassword = await bcrypt.hash(dto.newPassword, 10);

    await this.prisma.admin.update({
      where: { id: admin.id },
      data: { password: hashedPassword },
    });

    return {
      success: true,
      message: "Password changed successfully",
    };
  }

  /**
   * GET /api/v1/admin/settings/general
   */
  async getGeneralSettings() {
    const raw = await this.getRawSettingGroup("general", DEFAULT_GENERAL_SETTINGS);
    return {
      success: true,
      data: raw,
    };
  }

  /**
   * PATCH /api/v1/admin/settings/general
   */
  async updateGeneralSettings(dto: UpdateGeneralSettingsDto) {
    const existing = await this.getRawSettingGroup("general", DEFAULT_GENERAL_SETTINGS);

    const merged = {
      ...existing,
      ...dto,
      ...(dto.socialLinks && {
        socialLinks: {
          ...existing.socialLinks,
          ...dto.socialLinks,
        },
      }),
    };

    await this.saveRawSettingGroup("general", merged);

    return {
      success: true,
      message: "General settings updated successfully",
      data: merged,
    };
  }

  /**
   * GET /api/v1/admin/settings/payment
   */
  async getPaymentSettings() {
    const raw = await this.getRawSettingGroup("payment", DEFAULT_PAYMENT_SETTINGS);
    return {
      success: true,
      data: raw,
    };
  }

  /**
   * PATCH /api/v1/admin/settings/payment
   */
  async updatePaymentSettings(dto: UpdatePaymentSettingsDto) {
    const existing = await this.getRawSettingGroup("payment", DEFAULT_PAYMENT_SETTINGS);
    const dtoAny = dto as any;

    const merged = {
      ...existing,
      ...dto,
      ...(dtoAny.razorpay && {
        razorpay: {
          ...existing.razorpay,
          ...dtoAny.razorpay,
        },
      }),
      ...(dto.cod && {
        cod: {
          ...existing.cod,
          ...dto.cod,
        },
      }),
      ...(dto.upi && {
        upi: {
          ...existing.upi,
          ...dto.upi,
        },
      }),
      ...(dto.card && {
        card: {
          ...existing.card,
          ...dto.card,
        },
      }),
      ...(dto.wallet && {
        wallet: {
          ...existing.wallet,
          ...dto.wallet,
        },
      }),
      ...(dto.netbanking && {
        netbanking: {
          ...existing.netbanking,
          ...dto.netbanking,
        },
      }),
    };

    await this.saveRawSettingGroup("payment", merged);

    return {
      success: true,
      message: "Payment settings updated successfully",
      data: merged,
    };
  }

  /**
   * GET /api/v1/admin/settings/tax
   */
  async getTaxSettings() {
    const raw = await this.getRawSettingGroup("tax", DEFAULT_TAX_SETTINGS);
    const gstPct = Number(raw?.gstPercentage ?? 18);
    return {
      success: true,
      data: {
        ...raw,
        gstEnabled: true,
        taxInclusive: true,
        gstAppliesToDelivery: false,
        gstPercentage: Number.isFinite(gstPct) && gstPct > 0 ? gstPct : 18,
      },
    };
  }

  /**
   * PATCH /api/v1/admin/settings/tax
   */
  async updateTaxSettings(dto: UpdateTaxSettingsDto) {
    const existing = await this.getRawSettingGroup("tax", DEFAULT_TAX_SETTINGS);
    const rawPct = dto.gstPercentage !== undefined ? Number(dto.gstPercentage) : Number(existing?.gstPercentage ?? 18);
    const merged = {
      ...existing,
      ...dto,
      // Always enforce GST-inclusive pricing (no exclusive GST toggle).
      gstEnabled: true,
      taxInclusive: true,
      gstAppliesToDelivery: false,
      gstPercentage: Number.isFinite(rawPct) && rawPct > 0 ? rawPct : 18,
    };

    await this.saveRawSettingGroup("tax", merged);

    return {
      success: true,
      message: "Tax settings updated successfully",
      data: merged,
    };
  }

  /**
   * GET /api/v1/admin/settings/delivery
   */
  async getDeliverySettings() {
    const raw = await this.getRawSettingGroup("delivery", DEFAULT_DELIVERY_SETTINGS);
    return {
      success: true,
      data: raw,
    };
  }

  /**
   * PATCH /api/v1/admin/settings/delivery
   */
  async updateDeliverySettings(dto: UpdateDeliverySettingsDto) {
    const existing = await this.getRawSettingGroup("delivery", DEFAULT_DELIVERY_SETTINGS);
    const merged = {
      ...existing,
      ...dto,
    };

    if (merged.extraFeeName !== undefined && typeof merged.extraFeeName === "string") {
      merged.extraFeeName = merged.extraFeeName.trim();
    }

    const isEnabled = Boolean(merged.extraFeeEnabled);
    const name = merged.extraFeeName;

    if (isEnabled && (!name || typeof name !== "string" || name.trim() === "")) {
      throw new BadRequestException("extraFeeName is required and cannot be empty when extra fee is enabled");
    }

    await this.saveRawSettingGroup("delivery", merged);

    return {
      success: true,
      message: "Delivery settings updated successfully",
      data: merged,
    };
  }

  /**
   * GET /api/v1/admin/settings/manufacturing
   */
  async getManufacturingSettings() {
    const raw = await this.getRawSettingGroup("manufacturing", DEFAULT_MANUFACTURING_SETTINGS);
    return {
      success: true,
      data: raw,
    };
  }

  /**
   * PATCH /api/v1/admin/settings/manufacturing
   */
  async updateManufacturingSettings(dto: UpdateManufacturingSettingsDto) {
    const existing = await this.getRawSettingGroup("manufacturing", DEFAULT_MANUFACTURING_SETTINGS);
    const merged = {
      ...existing,
      ...dto,
    };

    await this.saveRawSettingGroup("manufacturing", merged);

    return {
      success: true,
      message: "Manufacturing settings updated successfully",
      data: merged,
    };
  }

  /**
   * GET /api/v1/settings/public
   * Public general settings for customer frontend (social links, contact info, maintenance mode, delivery & payment rules)
   */
  async getPublicGeneralSettings() {
    const [general, delivery, tax, payment, manufacturing] = await Promise.all([
      this.getRawSettingGroup("general", DEFAULT_GENERAL_SETTINGS),
      this.getRawSettingGroup("delivery", DEFAULT_DELIVERY_SETTINGS),
      this.getRawSettingGroup("tax", DEFAULT_TAX_SETTINGS),
      this.getRawSettingGroup("payment", DEFAULT_PAYMENT_SETTINGS),
      this.getRawSettingGroup("manufacturing", DEFAULT_MANUFACTURING_SETTINGS),
    ]);

    return {
      success: true,
      data: {
        general: {
          storeName: general.storeName || DEFAULT_GENERAL_SETTINGS.storeName,
          socialLinks: general.socialLinks || DEFAULT_GENERAL_SETTINGS.socialLinks,
          supportEmail: general.supportEmail || DEFAULT_GENERAL_SETTINGS.supportEmail,
          supportPhone: general.supportPhone || DEFAULT_GENERAL_SETTINGS.supportPhone,
          maintenanceMode: Boolean(general.maintenanceMode),
        },
        delivery: {
          deliveryFeeEnabled: Boolean(delivery.deliveryFeeEnabled),
          deliveryFee: Number(delivery.deliveryFee ?? 0),
          freeDeliveryThreshold: Number(delivery.freeDeliveryThreshold ?? 0),
          estimatedDays: Number(delivery.estimatedDays ?? 3),
          courierDefault: delivery.courierDefault || "Delhivery",
          extraFeeEnabled: Boolean(delivery.extraFeeEnabled),
          extraFeeName: delivery.extraFeeName || null,
          extraFeeAmount: Number(delivery.extraFeeAmount ?? 0),
          isExtraFeeCompulsory: Boolean(delivery.isExtraFeeCompulsory ?? true),
          returnWindowDays: Number(delivery.returnWindowDays ?? 7),
        },
        tax: {
          gstEnabled: true,
          gstPercentage: Number(tax.gstPercentage ?? 18) > 0 ? Number(tax.gstPercentage) : 18,
          gstNumber: tax.gstNumber || null,
          gstAppliesToDelivery: false,
          taxInclusive: true,
        },
        manufacturing: (() => {
          const m = manufacturing || {};
          const hasData = Boolean(
            (m.manufacturerName && m.manufacturerName.trim()) ||
            (m.marketedBy && m.marketedBy.trim()) ||
            (m.manufacturerAddress && m.manufacturerAddress.trim())
          );
          if (!hasData) return null;
          return {
            manufacturerName: m.manufacturerName ? m.manufacturerName.trim() : null,
            manufacturerAddress: m.manufacturerAddress ? m.manufacturerAddress.trim() : null,
            marketedBy: m.marketedBy ? m.marketedBy.trim() : null,
            countryOfOrigin: m.countryOfOrigin ? m.countryOfOrigin.trim() : "India",
            consumerCareEmail: m.consumerCareEmail ? m.consumerCareEmail.trim() : null,
            consumerCarePhone: m.consumerCarePhone ? m.consumerCarePhone.trim() : null,
            qualityStandard: m.qualityStandard ? m.qualityStandard.trim() : null,
            cinNumber: m.cinNumber ? m.cinNumber.trim() : null,
            shelfLife: m.shelfLife ? m.shelfLife.trim() : null,
          };
        })(),
        payment: {
          razorpay: {
            enabled: Boolean(payment.razorpay?.enabled ?? true),
          },
          cod: {
            enabled: Boolean(payment.cod?.enabled ?? true),
            minOrderAmount: Number(payment.cod?.minOrderAmount ?? 0),
            maxOrderAmount: Number(payment.cod?.maxOrderAmount ?? 50000),
            extraFeeEnabled: Boolean(payment.cod?.extraFeeEnabled),
            extraFee: Number(payment.cod?.extraFee ?? 0),
          },
          upi: {
            enabled: Boolean(payment.upi?.enabled ?? true),
          },
          card: {
            enabled: Boolean(payment.card?.enabled ?? true),
          },
          wallet: {
            enabled: Boolean(payment.wallet?.enabled ?? true),
          },
          netbanking: {
            enabled: Boolean(payment.netbanking?.enabled ?? true),
          },
        },
      },
    };
  }
}
