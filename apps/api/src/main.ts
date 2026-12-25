import { ConsoleLogger } from '@nestjs/common';
import { createApp, prepareDatabase } from './app.js';
import { loadConfig } from './common/config.js';

const config = loadConfig();
const app = await createApp(config, {
  logger: new ConsoleLogger({ json: true, logLevels: ['log', 'warn', 'error'] }),
});
await prepareDatabase(app);
await app.listen(config.HTTP_PORT, config.HTTP_HOST);
