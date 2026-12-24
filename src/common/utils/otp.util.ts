import { randomInt } from 'crypto';

/** 6-digit OTP from a CSPRNG. Math.random() output is predictable. */
export function generateOtp(): string {
  return randomInt(100000, 1000000).toString();
}
