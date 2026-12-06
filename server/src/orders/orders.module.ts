import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { CheckoutService } from './checkout.service';
import { OrdersController } from './orders.controller';
import { OrdersService } from './orders.service';

@Module({
  imports: [AuthModule],
  controllers: [OrdersController],
  providers: [CheckoutService, OrdersService],
  // The cart's price preview (T11.3) prices through the same checkout code.
  exports: [CheckoutService],
})
export class OrdersModule {}
