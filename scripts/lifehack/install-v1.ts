import fs from 'fs';
import path from 'path';

interface InstallOptions {
  jid: string;
  morningCron: string;
  eveningCron: string;
  contextPackDailyCron: string;
  contextPackWeeklyCron: string;
  dryRun: boolean;
}

function parseArgs(argv: string[]): InstallOptions {
  const opts: InstallOptions = {
    jid: process.env.LIFEHACK_TARGET_JID || '',
    morningCron: '0 8 * * *',
    eveningCron: '30 21 * * *',
    contextPackDailyCron: '15 2 * * *',
    contextPackWeeklyCron: '45 21 * * 0',
    dryRun: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    switch (arg) {
      case '--jid':
        opts.jid = argv[++i] || '';
        break;
      case '--morning-cron':
        opts.morningCron = argv[++i] || opts.morningCron;
        break;
      case '--evening-cron':
        opts.eveningCron = argv[++i] || opts.eveningCron;
        break;
      case '--context-pack-daily-cron':
        opts.contextPackDailyCron = argv[++i] || opts.contextPackDailyCron;
        break;
      case '--context-pack-weekly-cron':
        opts.contextPackWeeklyCron = argv[++i] || opts.contextPackWeeklyCron;
        break;
      case '--dry-run':
        opts.dryRun = true;
        break;
      case '--help':
      case '-h':
        printHelp();
        process.exit(0);
      default:
        if (arg.startsWith('-')) {
          throw new Error(`Unknown option: ${arg}`);
        }
        break;
    }
  }

  if (!opts.jid) {
    throw new Error('Missing --jid. Example: --jid "tg:123456789"');
  }

  return opts;
}

function printHelp(): void {
  console.log('LifeHack v1 task installer');
  console.log('');
  console.log('Usage:');
  console.log('  npm run lifehack:install-tasks -- --jid "tg:<CHAT_ID>"');
  console.log('');
  console.log('Options:');
  console.log('  --jid <jid>             target chat JID (required)');
  console.log('  --morning-cron <expr>   default: "0 8 * * *"');
  console.log('  --evening-cron <expr>   default: "30 21 * * *"');
  console.log('  --context-pack-daily-cron <expr>   default: "15 2 * * *"');
  console.log('  --context-pack-weekly-cron <expr>  default: "45 21 * * 0"');
  console.log('  --dry-run               print task payloads without writing files');
  console.log('');
  console.log('Environment fallback: LIFEHACK_TARGET_JID');
}

function readPrompt(filePath: string): string {
  if (!fs.existsSync(filePath)) {
    throw new Error(`Prompt file not found: ${filePath}`);
  }
  return fs.readFileSync(filePath, 'utf-8').trim();
}

function buildTaskPayload(args: {
  prompt: string;
  cron: string;
  jid: string;
}): Record<string, string> {
  return {
    type: 'schedule_task',
    prompt: args.prompt,
    schedule_type: 'cron',
    schedule_value: args.cron,
    context_mode: 'isolated',
    targetJid: args.jid,
    createdBy: 'main',
    timestamp: new Date().toISOString(),
  };
}

function writeTaskFile(
  tasksDir: string,
  label: string,
  payload: Record<string, string>,
): string {
  fs.mkdirSync(tasksDir, { recursive: true });
  const id = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const filePath = path.join(tasksDir, `${id}-${label}.json`);
  fs.writeFileSync(filePath, `${JSON.stringify(payload, null, 2)}\n`, 'utf-8');
  return filePath;
}

function main(): void {
  const opts = parseArgs(process.argv.slice(2));

  const projectRoot = process.cwd();
  const promptsDir = path.join(projectRoot, 'groups', 'main', 'lifehack', 'prompts');
  const morningPromptPath = path.join(promptsDir, 'morning-guided-2touch.txt');
  const eveningPromptPath = path.join(promptsDir, 'evening-guided-2touch.txt');
  const contextPackDailyPromptPath = path.join(promptsDir, 'context-pack-daily-rollup.txt');
  const contextPackWeeklyPromptPath = path.join(promptsDir, 'context-pack-weekly-rollup.txt');
  const tasksDir = path.join(projectRoot, 'data', 'ipc', 'main', 'tasks');

  const morningPrompt = readPrompt(morningPromptPath);
  const eveningPrompt = readPrompt(eveningPromptPath);
  const contextPackDailyPrompt = readPrompt(contextPackDailyPromptPath);
  const contextPackWeeklyPrompt = readPrompt(contextPackWeeklyPromptPath);

  const taskPayloads = [
    {
      label: 'lifehack-morning',
      payload: buildTaskPayload({
        prompt: morningPrompt,
        cron: opts.morningCron,
        jid: opts.jid,
      }),
    },
    {
      label: 'lifehack-evening',
      payload: buildTaskPayload({
        prompt: eveningPrompt,
        cron: opts.eveningCron,
        jid: opts.jid,
      }),
    },
    {
      label: 'lifehack-context-pack-daily',
      payload: buildTaskPayload({
        prompt: contextPackDailyPrompt,
        cron: opts.contextPackDailyCron,
        jid: opts.jid,
      }),
    },
    {
      label: 'lifehack-context-pack-weekly',
      payload: buildTaskPayload({
        prompt: contextPackWeeklyPrompt,
        cron: opts.contextPackWeeklyCron,
        jid: opts.jid,
      }),
    },
  ];

  if (opts.dryRun) {
    for (const task of taskPayloads) {
      console.log(`[DRY RUN] ${task.label} payload:`);
      console.log(JSON.stringify(task.payload, null, 2));
      console.log('');
    }
    return;
  }

  const writtenFiles = taskPayloads.map((task) => ({
    label: task.label,
    file: writeTaskFile(tasksDir, task.label, task.payload),
  }));

  console.log('LifeHack v1 schedule requests written:');
  for (const item of writtenFiles) {
    console.log(`- ${item.label}: ${item.file}`);
  }
  console.log('');
  console.log('Next: ensure NanoClaw service is running so IPC watcher can consume these files.');
}

main();
