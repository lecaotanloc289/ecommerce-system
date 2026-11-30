import { Injectable, type OnApplicationShutdown, type OnModuleInit } from '@nestjs/common';
import { prisma } from '@repo/db';

/**
 * The ONLY consumer of the @repo/db prisma singleton in the server.
 * Inject PrismaService and use `prismaService.client.<model>` for queries.
 */
@Injectable()
export class PrismaService implements OnModuleInit, OnApplicationShutdown {
  readonly client = prisma;

  async onModuleInit(): Promise<void> {
    await this.client.$connect();
  }

  /**
   * `onApplicationShutdown`, not `onModuleDestroy`: Nest runs destroy hooks BEFORE the HTTP
   * server drains, so requests still in flight during a graceful shutdown would query a pool that
   * was just closed (Prisma silently reconnects it, leaving connections open at exit).
   */
  async onApplicationShutdown(): Promise<void> {
    await this.client.$disconnect();
  }
}
