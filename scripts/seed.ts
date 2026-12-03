import { db, sources } from '../src/lib/db';
import { encrypt } from '../src/lib/security';
import { defaultConfig } from '../src/lib/types';
import { nextRun } from '../src/lib/schedule';
if (sources().length) {
  console.error('仅允许在空数据库中添加演示数据，请使用独立 DATA_DIR。');
  process.exit(1);
}
const names = ['[演示] AI 行业观察', '[演示] 开发者社区', '[演示] 产品与设计'];
const texts = [
  '开源生态动态：新的开发工具发布，支持本地运行与自定义工作流。',
  '本周技术分享：如何让消息处理更稳定？关注队列、幂等与失败恢复。',
  '产品观察：把重要的信息变成行动，减少重复工作。',
];
for (let index = 0; index < names.length; index++) {
  const result = db()
    .prepare('INSERT INTO sources(name,peer,kind,enabled,created_at) VALUES (?,?,?,0,?)')
    .run(names[index], '@relay_demo_' + index, index === 1 ? 'group' : 'channel', Date.now());
  const id = Number(result.lastInsertRowid);
  for (let i = 0; i < 55 - index * 13; i++) {
    const date = Date.now() - i * 2 * 3600000 - index * 1200000;
    db()
      .prepare(
        'INSERT INTO messages(source_id,telegram_id,sender_id,sender_name,type,text,date,link,created_at) VALUES (?,?,?,?,?,?,?,?,?)',
      )
      .run(id, i + 1, '1000' + index, '演示用户', 'text', texts[(i + index) % 3], date, '', date);
  }
  const config = { ...defaultConfig, intervalMinutes: index === 0 ? 30 : 60 };
  db()
    .prepare(
      'INSERT INTO tasks(source_id,name,enabled,next_run,config,created_at) VALUES (?,?,0,?,?,?)',
    )
    .run(
      id,
      ['[演示] AI 情报简报', '[演示] 社区重点速览', '[演示] 每日灵感摘录'][index],
      nextRun(config),
      encrypt(config),
      Date.now(),
    );
}
console.log('已创建明确标记的演示来源、消息和暂停任务。不会连接 Telegram 或发送输出。');
db().close();
