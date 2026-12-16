import { env } from './config/env.js';
import { connectDb } from './config/db.js';
import { createApp } from './app.js';
import { Student } from './models/index.js';
import { resetStuckDeliveries } from './services/publish.js';
import { startAutomation } from './services/automation.js';

await connectDb();
await resetStuckDeliveries();

// Student names are kept in capitals. This fixes any
// saved before that rule; it does nothing once all are.
await Student.updateMany({ name: /[a-z]|\s{2,}/ }, [
  {
    $set: {
      name: {
        $toUpper: {
          $trim: {
            input: {
              $replaceAll: {
                input: '$name',
                find: '  ',
                replacement: ' ',
              },
            },
          },
        },
      },
    },
  },
], { updatePipeline: true });

createApp().listen(env.PORT, () => {
  console.log(`API listening on :${env.PORT}`);
  // Open terms / start sessions whose start date has come
  startAutomation();
});
