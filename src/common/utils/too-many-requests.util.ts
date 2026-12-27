import { HttpException, HttpStatus } from '@nestjs/common';

function waitTime(seconds: number): string {
  const [amount, unit] =
    seconds <= 90
      ? [seconds, 'second']
      : seconds <= 90 * 60
        ? [Math.ceil(seconds / 60), 'minute']
        : [Math.ceil(seconds / 3600), 'hour'];
  return `${amount} ${unit}${amount === 1 ? '' : 's'}`;
}

/** A 429 whose message can be shown to customers as it is. */
export function tooManyRequests(waitSeconds: number, reason = ''): HttpException {
  const retryAfter = Math.max(1, Math.ceil(waitSeconds));
  return new HttpException(
    {
      message: `${reason && `${reason} `}Please wait ${waitTime(retryAfter)} and try again.`,
      retryAfter,
    },
    HttpStatus.TOO_MANY_REQUESTS,
  );
}
