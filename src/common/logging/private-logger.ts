import { ConsoleLogger, LogLevel } from '@nestjs/common';
import { inspect } from 'util';
import { hidePrivateData } from '../utils/private-data.util';

function clean(message: unknown): unknown {
  if (typeof message === 'function') return message;
  return hidePrivateData(typeof message === 'string' ? message : inspect(message, { depth: 5 }));
}

/**
 * Every log line of the server goes through here. Services should not log private data in the
 * first place; this also covers text they do not write, like errors of the database or a courier.
 */
export class PrivateLogger extends ConsoleLogger {
  protected override printMessages(
    messages: unknown[],
    context?: string,
    logLevel?: LogLevel,
    writeStreamType?: 'stdout' | 'stderr',
    errorStack?: unknown,
  ): void {
    super.printMessages(
      messages.map(clean),
      context,
      logLevel,
      writeStreamType,
      errorStack && clean(errorStack),
    );
  }

  protected override printStackTrace(stack: string): void {
    super.printStackTrace(stack && hidePrivateData(String(stack)));
  }
}
