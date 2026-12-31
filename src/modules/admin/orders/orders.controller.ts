import { Response } from 'express';
import {
  Body,
  Controller,
  Get,
  Param,
  Patch,
  Post,
  Query,
  Res,
} from '@nestjs/common';
import { OrdersService } from './orders.service';
import { AdminAuth, CurrentUser } from '../../../common';
import {
  AdminCancelOrderDto,
  AdminOrdersQueryDto,
  AdminRefundOrderDto,
  ConfirmCodRefundDto,
  ProcessReturnQcDto,
  UpdateOrderStatusDto,
} from './dto/admin-order.dto';

@AdminAuth()
@Controller('admin/orders')
export class OrdersController {
  constructor(private readonly ordersService: OrdersService) {}

  /**
   * GET /api/v1/admin/orders
   * List all orders with filters, search, sorting, and pagination
   */
  @Get()
  async getOrders(@Query() query: AdminOrdersQueryDto) {
    return this.ordersService.getOrders(query);
  }

  /**
   * GET /api/v1/admin/orders/:id/invoice
   * Generate tax invoice with GST breakdown
   */

  /**
   * GET /api/v1/admin/orders/:id/invoice/pdf
   * Generate downloadable PDF invoice
   */
  @Get(':id/invoice/pdf')
  async getOrderInvoicePdf(
    @Param('id') id: string,
    @Res() res: Response,
  ) {
    const { buffer, orderNumber } = await this.ordersService.getOrderInvoicePdf(id);
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="Invoice-${orderNumber}.pdf"`);
    res.send(buffer);
  }

  @Get(':id/invoice')
  async getOrderInvoice(@Param('id') id: string) {
    return this.ordersService.getOrderInvoice(id);
  }

  /**
   * GET /api/v1/admin/orders/:id/packing-slip
   * Generate warehouse fulfillment packing slip
   */
  @Get(':id/packing-slip')
  async getPackingSlip(@Param('id') id: string) {
    return this.ordersService.getPackingSlip(id);
  }

  /**
   * GET /api/v1/admin/orders/:id
   * Get complete details of an order
   */
  @Get(':id')
  async getOrderById(@Param('id') id: string) {
    return this.ordersService.getOrderById(id);
  }

  /**
   * PATCH /api/v1/admin/orders/:id/status
   * Update order status and courier tracking info
   */
  @Patch(':id/status')
  async updateOrderStatus(
    @Param('id') id: string,
    @Body() dto: UpdateOrderStatusDto,
    @CurrentUser('id') adminId?: string,
  ) {
    return this.ordersService.updateOrderStatus(id, dto, adminId);
  }

  /**
   * POST /api/v1/admin/orders/:id/cancel
   * Cancel order and restock inventory
   */
  @Post(':id/cancel')
  async cancelOrder(
    @Param('id') id: string,
    @Body() dto: AdminCancelOrderDto,
    @CurrentUser('id') adminId: string,
  ) {
    return this.ordersService.cancelOrder(id, dto, adminId);
  }

  /**
   * POST /api/v1/admin/orders/:id/retry-cancellation
   * Safely retry a pending/failed courier cancellation or RTO recall
   */
  @Post(':id/retry-cancellation')
  async retryCancellation(
    @Param('id') id: string,
    @CurrentUser('id') adminId: string,
  ) {
    return this.ordersService.retryCancellation(id, adminId);
  }

  /**
   * POST /api/v1/admin/orders/returns/:returnId/confirm-received
   * Confirm physical receipt of returned goods at warehouse
   */
  @Post("returns/:returnId/confirm-received")
  async confirmReturnReceived(@Param("returnId") returnId: string) {
    return this.ordersService.confirmReturnReceived(returnId);
  }

  @Post("returns/:returnId/qc")
  async processReturnQc(
    @Param("returnId") returnId: string,
    @Body() dto: ProcessReturnQcDto,
    @CurrentUser('id') adminId: string,
  ) {
    return this.ordersService.processReturnQc(returnId, dto, adminId);
  }

  @Get(':id/refunds')
  async getOrderRefundHistory(@Param('id') id: string) {
    return this.ordersService.getOrderRefundHistory(id);
  }

  /**
   * POST /api/v1/admin/orders/:id/confirm-cod-refund
   * Mark COD refund as manually completed by admin
   */
  @Post(':id/confirm-cod-refund')
  async confirmCodRefund(
    @Param("id") id: string,
    @Body() dto: ConfirmCodRefundDto,
    @CurrentUser('id') adminId: string,
  ) {
    return this.ordersService.confirmCodRefund(id, dto, adminId);
  }

  /**
   * POST /api/v1/admin/orders/:id/refund
   * Send the money of a paid online order back through Razorpay
   */
  @Post(':id/refund')
  async processRefund(
    @Param('id') id: string,
    @Body() dto: AdminRefundOrderDto,
    @CurrentUser('id') adminId: string,
  ) {
    return this.ordersService.processRefund(id, dto, adminId);
  }
}
