#!/usr/bin/env node
/**
 * CLI для разовых операций с MAX API.
 *   node src/cli.js me
 *   node src/cli.js subscribe https://max-bot.example.ru/webhook/max
 *   node src/cli.js subscriptions
 *   node src/cli.js unsubscribe https://max-bot.example.ru/webhook/max
 *   node src/cli.js send <user_id|chat_id> "текст"
 *   node src/cli.js menu <user_id|chat_id>
 */
import { cfg } from './config.js';
import { max, sendLong } from './max.js';
import { WELCOME } from './messages.js';
import { mainMenu } from './keyboards.js';

const [cmd, ...args] = process.argv.slice(2);

const UPDATE_TYPES = [
  'message_created',
  'message_callback',
  'message_edited',
  'bot_started',
  'bot_added',
  'bot_removed',
];

async function main() {
  switch (cmd) {
    case 'me': {
      console.log(JSON.stringify(await max.getMe(), null, 2));
      break;
    }
    case 'subscriptions': {
      console.log(JSON.stringify(await max.getUserSubscriptions(), null, 2));
      break;
    }
    case 'subscribe': {
      const url = args[0] || `${cfg.publicUrl}/webhook/max`;
      const res = await max.subscribeWebhook(url, cfg.webhookSecret, UPDATE_TYPES);
      console.log(JSON.stringify({ subscribed: url, res }, null, 2));
      break;
    }
    case 'unsubscribe': {
      const url = args[0] || `${cfg.publicUrl}/webhook/max`;
      console.log(JSON.stringify(await max.unsubscribeWebhook(url), null, 2));
      break;
    }
    case 'send': {
      const [target, text] = args;
      if (!target || !text) throw new Error('usage: send <user_id|chat_id> "text"');
      const asChat = target.startsWith('chat:');
      await sendLong({
        chatId: asChat ? target.slice(5) : undefined,
        userId: asChat ? undefined : target,
        text,
      });
      console.log('sent');
      break;
    }
    case 'menu': {
      const target = args[0];
      if (!target) throw new Error('usage: menu <user_id|chat_id>');
      const asChat = target.startsWith('chat:');
      await sendLong({
        chatId: asChat ? target.slice(5) : undefined,
        userId: asChat ? undefined : target,
        text: WELCOME,
        attachments: mainMenu(cfg.managerMaxUrl),
      });
      console.log('sent');
      break;
    }
    default:
      console.log('commands: me | subscriptions | subscribe [url] | unsubscribe [url] | send <id> "text" | menu <id>');
  }
}

main().catch((err) => {
  console.error(String(err));
  process.exit(1);
});
