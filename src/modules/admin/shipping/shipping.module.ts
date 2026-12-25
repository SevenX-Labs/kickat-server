import { NotificationsModule } from "../../notifications/notifications.module";
import { PaymentsModule } from "../../payments/payments.module";
import { Module, forwardRef } from "@nestjs/common";
import { ShippingService } from "./shipping.service";
import { ShippingController } from "./shipping.controller";
import { EkartWebhookController } from "./ekart-webhook.controller";
import { EkartWebhookService } from "./ekart-webhook.service";
import { DelhiveryWebhookController } from "./delhivery-webhook.controller";
import { DelhiveryWebhookService } from "./delhivery-webhook.service";
import { DelhiveryProvider } from "./providers/delhivery.provider";
import { NullShippingProvider } from "./providers/null-shipping.provider";
import { EkartProvider } from "./providers/ekart.provider";
import { DeliveryEstimateService } from "./delivery-estimate.service";
import { DeliveryEstimateController } from "./delivery-estimate.controller";
import { OrderTrackingEventsService } from "./order-tracking-events.service";
import { PickupSchedulerService } from "./pickup-scheduler.service";
import { SettingsModule } from "../settings/settings.module";
import { ShipmentTrackingSyncService } from "./shipment-tracking-sync.service";

@Module({
  imports: [NotificationsModule, SettingsModule, forwardRef(() => PaymentsModule)],
  controllers: [
    ShippingController,
    EkartWebhookController,
    DelhiveryWebhookController,
    DeliveryEstimateController,
  ],
  providers: [
    ShippingService,
    EkartWebhookService,
    DelhiveryWebhookService,
    NullShippingProvider,
    EkartProvider,
    DelhiveryProvider,
    DeliveryEstimateService,
    OrderTrackingEventsService,
    ShipmentTrackingSyncService,
    PickupSchedulerService,
  ],
  exports: [
    ShippingService,
    EkartWebhookService,
    DelhiveryWebhookService,
    NullShippingProvider,
    EkartProvider,
    DelhiveryProvider,
    DeliveryEstimateService,
    OrderTrackingEventsService,
    ShipmentTrackingSyncService,
  ],
})
export class ShippingModule {}
