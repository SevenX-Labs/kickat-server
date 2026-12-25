import {
  Body,
  Controller,
  Get,
  Optional,
  Param,
  Patch,
  Post,
  Query,
} from '@nestjs/common';
import { ShippingService } from './shipping.service';
import { PickupSchedulerService } from './pickup-scheduler.service';
import { ShipmentTrackingSyncService } from './shipment-tracking-sync.service';
import { AdminAuth } from '../../../common';
import {
  AdminShipmentsQueryDto,
  AssignCourierDto,
  RequestPickupDto,
  UpdateShipmentStatusDto,
} from './dto/admin-shipping.dto';

@AdminAuth()
@Controller(['admin/shipments', 'admin/shipping'])
export class ShippingController {
  constructor(
    private readonly shippingService: ShippingService,
    @Optional()
    private readonly trackingSync?: ShipmentTrackingSyncService,
    @Optional()
    private readonly pickupScheduler?: PickupSchedulerService,
  ) {}

  /**
   * GET /api/v1/admin/shipments (or /api/v1/admin/shipping)
   * List all shipments with filtering, search, and KPI counters
   */
  @Get()
  async getShipments(@Query() query: AdminShipmentsQueryDto) {
    return this.shippingService.getShipments(query);
  }

  /**
   * GET /api/v1/admin/shipments/:id/tracking
   * Live tracking timeline with checkpoints and courier tracking URL
   */
  @Get(':id/tracking')
  async getShipmentTracking(@Param('id') id: string) {
    await this.trackingSync?.refreshIfStale(id, { force: true });
    return this.shippingService.getShipmentTracking(id);
  }

  /**
   * GET /api/v1/admin/shipments/:id/label
   * Courier shipping label (PDF URL) for a booked shipment
   */
  @Get(':id/label')
  async getShippingLabel(@Param('id') id: string) {
    return this.shippingService.getShippingLabel(id);
  }

  /**
   * POST /api/v1/admin/shipments/pickup-request
   * Ask the courier to collect packed parcels from the warehouse
   */
  @Post('pickup-request')
  async requestPickup(@Body() dto: RequestPickupDto) {
    return this.pickupScheduler
      ? this.pickupScheduler.requestManually(dto)
      : this.shippingService.requestPickup(dto);
  }

  /**
   * GET /api/v1/admin/shipments/pickup-plan
   * Today's pickup status and the next automatic pickup
   */
  @Get('pickup-plan')
  async getPickupPlan() {
    return this.pickupScheduler?.getPlan();
  }

  /**
   * GET /api/v1/admin/shipments/:id
   * Get complete shipment details
   */
  @Get(':id')
  async getShipmentById(@Param('id') id: string) {
    return this.shippingService.getShipmentById(id);
  }

  /**
   * POST /api/v1/admin/shipments/:id/book
   * Push / retry booking a forward shipment with the active courier
   */
  @Post(':id/book')
  async bookShipment(@Param('id') id: string) {
    return this.shippingService.bookShipment(id);
  }

  /**
   * POST /api/v1/admin/shipments/:id/assign
   * Assign courier partner and generate AWB number
   */
  @Post(':id/assign')
  async assignCourier(
    @Param('id') id: string,
    @Body() dto: AssignCourierDto,
  ) {
    return this.shippingService.assignCourier(id, dto);
  }

  /**
   * PATCH /api/v1/admin/shipments/:id/status
   * Update shipment delivery status (SHIPPED, OUT_FOR_DELIVERY, DELIVERED, RTO)
   */
  @Patch(':id/status')
  async updateShipmentStatus(
    @Param('id') id: string,
    @Body() dto: UpdateShipmentStatusDto,
  ) {
    return this.shippingService.updateShipmentStatus(id, dto);
  }
}
