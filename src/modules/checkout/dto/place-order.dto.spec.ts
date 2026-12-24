import 'reflect-metadata';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { BuyNowItemDto } from './place-order.dto';

describe('BuyNowItemDto', () => {
  const validateQuantity = (quantity: unknown) =>
    validate(
      plainToInstance(BuyNowItemDto, {
        productId: '11111111-1111-4111-8111-111111111111',
        quantity,
      }),
    );

  it.each([1, 100])('accepts quantity %s', async (quantity) => {
    expect(await validateQuantity(quantity)).toHaveLength(0);
  });

  it.each([-1, 0, 0.01, 1.5, 101, NaN, 'abc'])('rejects quantity %s', async (quantity) => {
    expect(await validateQuantity(quantity)).not.toHaveLength(0);
  });
});
