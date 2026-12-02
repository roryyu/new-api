import { NestFactory } from '@nestjs/core';
import { AppModule } from './app.module';
import { loadEnv } from './config/env';

describe('full AppModule boot', () => {
  it('initializes the wired module graph', async () => {
    const app = await NestFactory.create(AppModule, {
      logger: ['error', 'warn'],
      bodyParser: false,
    });
    await app.init();
    await app.close();
  }, 120_000);
});
