'use client';
import { useState } from 'react';
import { Plus, Trash2, Radio, Clock3, ListFilter, Sparkles, Send } from 'lucide-react';
import {
  defaultConfig,
  type Source,
  type Task,
  type TaskConfig,
  type Rule,
  type Action,
  type MessageType,
} from '@/lib/types';
import { api, Modal, Submit, ErrorText } from './ui';
import { renderMessageTemplate, usesResultTemplate } from '@/lib/message-template';
export const typeLabels: Record<MessageType, string> = {
  text: '文本',
  photo: '图片',
  video: '视频',
  file: '文件',
  voice: '语音',
  audio: '音频',
  sticker: '贴纸',
};
const split = (s: string) =>
  s
    .split(/[，,\n]/)
    .map((s) => s.trim())
    .filter(Boolean);
export function SourceEditor({
  source,
  onClose,
  onSaved,
}: {
  source?: Source;
  onClose: () => void;
  onSaved: () => void;
}) {
  const [form, setForm] = useState({
    name: source?.name || '',
    peer: source?.peer || '',
    kind: source?.kind || 'channel',
    enabled: source ? !!source.enabled : true,
    users: source?.users.join(', ') || '',
    types: source?.types || (Object.keys(typeLabels) as MessageType[]),
    exclude: source?.exclude.join(', ') || '',
  });
  const [error, setError] = useState(''),
    [busy, setBusy] = useState(false);
  return (
    <Modal
      title={source ? '编辑消息来源' : '添加消息来源'}
      subtitle="连接你关注的频道、群组或个人会话"
      onClose={onClose}
    >
      <form
        onSubmit={async (e) => {
          e.preventDefault();
          setBusy(true);
          setError('');
          try {
            await api('sources' + (source ? '/' + source.id : ''), source ? 'PUT' : 'POST', {
              ...form,
              users: split(form.users),
              exclude: split(form.exclude),
            });
            onSaved();
          } catch (e) {
            setError((e as Error).message);
          } finally {
            setBusy(false);
          }
        }}
      >
        <div className="form-content">
          <label>
            来源名称
            <input
              value={form.name}
              onChange={(e) => setForm({ ...form, name: e.target.value })}
              placeholder="例如：AI 行业动态"
              required
              maxLength={100}
            />
          </label>
          <div className="field-row">
            <label>
              来源类型
              <select
                value={form.kind}
                onChange={(e) => setForm({ ...form, kind: e.target.value as Source['kind'] })}
              >
                <option value="channel">频道</option>
                <option value="group">群组</option>
                <option value="user">个人会话</option>
              </select>
            </label>
            <label>
              会话标识
              <input
                value={form.peer}
                disabled={!!source}
                onChange={(e) => setForm({ ...form, peer: e.target.value })}
                placeholder="@channel 或 -100…"
                required
              />
            </label>
          </div>
          <p className="field-hint">
            使用公开用户名、t.me 链接或对话 ID。登录账号需要有权访问该会话。
          </p>
          {form.kind === 'group' && (
            <label>
              仅监听指定用户 <span className="optional">可选</span>
              <input
                value={form.users}
                onChange={(e) => setForm({ ...form, users: e.target.value })}
                placeholder="@username, 123456789"
              />
              <small>多个用户名或用户 ID 用逗号分隔，留空监听全部用户。</small>
            </label>
          )}
          <label>采集消息类型</label>
          <div className="checkbox-grid">
            {Object.entries(typeLabels).map(([key, label]) => (
              <label className="check" key={key}>
                <input
                  type="checkbox"
                  checked={form.types.includes(key as MessageType)}
                  onChange={(e) =>
                    setForm({
                      ...form,
                      types: e.target.checked
                        ? [...form.types, key as MessageType]
                        : form.types.filter((t) => t !== key),
                    })
                  }
                />
                {label}
              </label>
            ))}
          </div>
          <label>
            忽略包含以下内容的消息 <span className="optional">可选</span>
            <textarea
              value={form.exclude}
              onChange={(e) => setForm({ ...form, exclude: e.target.value })}
              rows={2}
              placeholder="广告, 推广, 加微信"
            />
            <small>多个关键词用逗号或换行分隔。</small>
          </label>
          <label className="check">
            <input
              type="checkbox"
              checked={form.enabled}
              onChange={(e) => setForm({ ...form, enabled: e.target.checked })}
            />
            保存后启用监听
          </label>
          <ErrorText error={error} />
        </div>
        <footer>
          <button type="button" className="secondary" onClick={onClose}>
            取消
          </button>
          <Submit busy={busy} />
        </footer>
      </form>
    </Modal>
  );
}
const newRule = (type: Rule['type']): Rule =>
  type === 'all' || type === 'mentionedMe'
    ? { type }
    : type === 'keywords'
      ? { type, include: [], exclude: [], mode: 'any' }
      : type === 'regex'
        ? { type, pattern: '', flags: 'i' }
        : { type, description: '' };
export function TaskEditor({
  task,
  sources,
  onClose,
  onSaved,
}: {
  task?: Task;
  sources: Source[];
  onClose: () => void;
  onSaved: () => void;
}) {
  const [name, setName] = useState(task?.name || '');
  const [sourceId, setSourceId] = useState(task?.source_id || sources[0]?.id || 0);
  const [config, setConfig] = useState<TaskConfig>(() =>
    structuredClone(task?.config || defaultConfig),
  );
  const [tab, setTab] = useState(0);
  const [headerText, setHeaderText] = useState<Record<string, string>>({});
  const [senderText, setSenderText] = useState(task?.config.senders?.join(', ') || '');
  const [previewing, setPreviewing] = useState<string | null>(null);
  const [templatePreview, setTemplatePreview] = useState<Record<string, string>>({});
  const [error, setError] = useState(''),
    [busy, setBusy] = useState(false);
  const update = (p: Partial<TaskConfig>) => setConfig((current) => ({ ...current, ...p }));
  const hasIntent = config.rules.some((rule) => rule.type === 'intent');
  const incompatibleTemplate =
    config.skipAI &&
    config.actions.some(
      (action) =>
        action.enabled &&
        action.type !== 'http' &&
        usesResultTemplate(action.messageTemplate ?? ''),
    );
  function changeSkipAI(skipAI: boolean) {
    update({ skipAI });
    setTemplatePreview({});
    setError('');
    setTab(skipAI ? 3 : 2);
  }
  const updateRule = (i: number, r: Rule) =>
    update({ rules: config.rules.map((v, index) => (index === i ? r : v)) });
  const updateAction = (i: number, a: Action) =>
    update({ actions: config.actions.map((v, index) => (index === i ? a : v)) });
  async function previewMessage(action: Action) {
    if (!task) return;
    setPreviewing(action.id);
    try {
      const run = await api<{
        output: string;
        source_name: string;
        id: number;
        created_at: number;
        matched_count: number;
        skipAI: boolean;
      }>('tasks/' + task.id + '/template-sample');
      if (run.skipAI !== !!config.skipAI)
        throw new Error('处理模式已改变，请保存后运行测试，再预览该模式的结果');
      const text = renderMessageTemplate(action.messageTemplate ?? '{{output}}', run.output, {
        task: name,
        source: sources.find((source) => source.id === sourceId)?.name || run.source_name,
        runId: String(run.id),
        date: new Date(run.created_at).toISOString(),
        count: String(run.matched_count),
      });
      setTemplatePreview((current) => ({ ...current, [action.id]: text }));
    } catch (e) {
      setTemplatePreview((current) => ({
        ...current,
        [action.id]: (e as Error).message.replace(/^APP:/, ''),
      }));
    } finally {
      setPreviewing(null);
    }
  }
  return (
    <Modal
      wide
      title={task ? '编辑处理任务' : '创建处理任务'}
      subtitle="把消息转化为有用的信息，自动送达你需要的地方"
      onClose={onClose}
    >
      <form
        onSubmit={async (e) => {
          e.preventDefault();
          setBusy(true);
          setError('');
          try {
            await api('tasks' + (task ? '/' + task.id : ''), task ? 'PUT' : 'POST', {
              name,
              source_id: sourceId,
              enabled: task ? !!task.enabled : true,
              config: {
                ...config,
                senders: split(senderText),
                actions: config.actions.map((a) => {
                  if (headerText[a.id] === undefined) return a;
                  try {
                    return { ...a, headers: JSON.parse(headerText[a.id]) };
                  } catch {
                    throw new Error('Headers 必须是有效 JSON 对象');
                  }
                }),
              },
            });
            onSaved();
          } catch (e) {
            setError((e as Error).message);
          } finally {
            setBusy(false);
          }
        }}
      >
        <div className="editor-tabs">
          {[
            ['基础与频次', Clock3],
            ['匹配规则', ListFilter],
            ['Prompt', Sparkles],
            ['输出动作', Send],
          ].map(([label, Icon], i) => (
            <button
              key={i}
              type="button"
              onClick={() => setTab(i)}
              className={tab === i ? 'active' : ''}
            >
              {typeof Icon !== 'string' && <Icon size={15} />} {String(label)}
              {i === 2 && config.skipAI ? ' · 已跳过' : ''}
            </button>
          ))}
        </div>
        <div className="form-content editor-content">
          {tab === 0 && (
            <>
              <div className="field-row">
                <label>
                  任务名称
                  <input
                    value={name}
                    onChange={(e) => setName(e.target.value)}
                    placeholder="例如：每日 AI 情报简报"
                    required
                  />
                </label>
                <label>
                  消息来源
                  <select
                    value={sourceId}
                    disabled={!!task}
                    onChange={(e) => setSourceId(Number(e.target.value))}
                  >
                    <option value={0} disabled>
                      选择消息来源
                    </option>
                    {sources.map((s) => (
                      <option key={s.id} value={s.id}>
                        {s.name}
                      </option>
                    ))}
                  </select>
                </label>
              </div>
              <label>执行频次</label>
              <div className="choice-cards">
                {[
                  ['immediate', '立即执行', '每条新消息独立匹配和处理'],
                  ['interval', '间隔执行', '聚合一段时间的消息'],
                  ['daily', '定时执行', '每天在指定时间处理'],
                ].map(([value, title, note]) => (
                  <button
                    type="button"
                    key={value}
                    className={config.schedule === value ? 'selected' : ''}
                    onClick={() => update({ schedule: value as TaskConfig['schedule'] })}
                  >
                    <Clock3 size={18} />
                    <strong>{title}</strong>
                    <small>{note}</small>
                  </button>
                ))}
              </div>
              {config.schedule === 'interval' && (
                <label>
                  间隔时间（分钟）
                  <input
                    type="number"
                    min={1}
                    max={10080}
                    value={config.intervalMinutes}
                    onChange={(e) => update({ intervalMinutes: Number(e.target.value) })}
                  />
                </label>
              )}
              {config.schedule === 'daily' && (
                <>
                  <label>
                    每天执行时间
                    <div className="times">
                      {config.times.map((t, i) => (
                        <div key={i}>
                          <input
                            type="time"
                            value={t}
                            onChange={(e) =>
                              update({
                                times: config.times.map((v, j) => (j === i ? e.target.value : v)),
                              })
                            }
                          />
                          <button
                            type="button"
                            className="icon-button"
                            disabled={config.times.length === 1}
                            onClick={() =>
                              update({ times: config.times.filter((_, j) => j !== i) })
                            }
                            aria-label="删除时间"
                          >
                            <Trash2 size={15} />
                          </button>
                        </div>
                      ))}
                      <button
                        type="button"
                        className="secondary"
                        onClick={() => update({ times: [...config.times, '12:00'] })}
                      >
                        <Plus size={14} />
                        添加时间
                      </button>
                    </div>
                  </label>
                  <label>
                    时区
                    <input
                      value={config.timezone}
                      onChange={(e) => update({ timezone: e.target.value })}
                      placeholder="Asia/Shanghai"
                    />
                  </label>
                </>
              )}
              <div className="info-note">
                <Radio size={18} />
                <span>
                  新任务从创建后的消息开始处理。
                  {config.schedule === 'immediate'
                    ? '每条一份执行记录，测试使用最近一条消息。'
                    : '测试使用最近 100 条消息。正式执行每批最多 500 条。'}
                </span>
              </div>
            </>
          )}
          {tab === 1 && (
            <>
              {config.skipAI && hasIntent && (
                <div className="info-note">
                  <Sparkles size={18} />
                  <span>已跳过 AI 生成；匹配规则中的 AI 意图识别仍会调用模型。</span>
                </div>
              )}
              <label>
                仅处理指定发送人的消息 <span className="optional">可选</span>
                <textarea
                  rows={2}
                  value={senderText}
                  onChange={(e) => setSenderText(e.target.value)}
                  placeholder="@user_a, @user_b, 123456789"
                />
                <small>
                  多个用户名或用户 ID
                  用逗号或换行分隔，留空处理全部发送人。先筛选发送人，再判断下面的规则；来源未采集的消息不会进入任务。
                </small>
              </label>
              <div className="rule-heading">
                <p className="muted">消息需要满足</p>
                <select
                  value={config.combine}
                  onChange={(e) => update({ combine: e.target.value as 'all' | 'any' })}
                >
                  <option value="all">全部规则（AND）</option>
                  <option value="any">任意规则（OR）</option>
                </select>
              </div>
              {config.rules.map((r, i) => (
                <div className="rule-card" key={i}>
                  <div className="rule-top">
                    <span className="step-number">{i + 1}</span>
                    <select
                      value={r.type}
                      onChange={(e) => updateRule(i, newRule(e.target.value as Rule['type']))}
                    >
                      <option value="all">全部消息</option>
                      <option value="mentionedMe">@ 当前采集账号</option>
                      <option value="keywords">关键词匹配</option>
                      <option value="regex">正则表达式</option>
                      <option value="intent">LLM 意图识别</option>
                    </select>
                    <button
                      type="button"
                      className="icon-button danger"
                      disabled={config.rules.length === 1}
                      onClick={() => update({ rules: config.rules.filter((_, j) => j !== i) })}
                      aria-label="删除规则"
                    >
                      <Trash2 size={16} />
                    </button>
                  </div>
                  {r.type === 'all' && <p className="field-hint">匹配此来源的所有有效消息。</p>}
                  {r.type === 'keywords' && (
                    <>
                      <label>
                        包含关键词
                        <input
                          defaultValue={r.include.join(', ')}
                          onBlur={(e) => updateRule(i, { ...r, include: split(e.target.value) })}
                          placeholder="AI, 大模型, 开源"
                        />
                      </label>
                      <div className="field-row">
                        <label>
                          匹配方式
                          <select
                            value={r.mode}
                            onChange={(e) =>
                              updateRule(i, { ...r, mode: e.target.value as 'any' | 'all' })
                            }
                          >
                            <option value="any">包含任意关键词</option>
                            <option value="all">包含全部关键词</option>
                          </select>
                        </label>
                        <label>
                          排除关键词
                          <input
                            defaultValue={r.exclude.join(', ')}
                            onBlur={(e) => updateRule(i, { ...r, exclude: split(e.target.value) })}
                            placeholder="广告, 推广"
                          />
                        </label>
                      </div>
                    </>
                  )}
                  {r.type === 'regex' && (
                    <div className="field-row">
                      <label>
                        正则表达式
                        <input
                          value={r.pattern}
                          onChange={(e) => updateRule(i, { ...r, pattern: e.target.value })}
                          placeholder="(发布|更新).*(模型|版本)"
                        />
                      </label>
                      <label>
                        Flags
                        <input
                          value={r.flags}
                          onChange={(e) => updateRule(i, { ...r, flags: e.target.value })}
                          placeholder="i"
                        />
                      </label>
                    </div>
                  )}
                  {r.type === 'intent' && (
                    <label>
                      描述你关注的内容
                      <textarea
                        value={r.description}
                        onChange={(e) => updateRule(i, { ...r, description: e.target.value })}
                        rows={3}
                        placeholder="关注新发布的 AI 产品、开源模型和开发者工具，排除营销广告。"
                      />
                      <small>使用系统 LLM 配置逐条识别，可能增加调用成本。</small>
                    </label>
                  )}
                </div>
              ))}
              <button
                type="button"
                className="dashed-button"
                onClick={() => update({ rules: [...config.rules, newRule('keywords')] })}
              >
                <Plus size={16} />
                添加匹配规则
              </button>
            </>
          )}
          {tab === 2 && (
            <div className="prompt-settings">
              {config.skipAI ? (
                <div className="generation-choice">
                  <div className="info-note">
                    <Send size={18} />
                    <span>
                      已跳过 AI 生成，直接输出命中的消息原文。原 Prompt
                      和输出格式已保留，恢复后继续使用。
                      {hasIntent ? '匹配阶段的 AI 意图识别仍会调用模型。' : ''}
                    </span>
                  </div>
                  <button type="button" className="secondary" onClick={() => changeSkipAI(false)}>
                    恢复 AI 生成
                  </button>
                </div>
              ) : (
                <>
                  <div className="generation-choice">
                    <div className="info-note">
                      <Send size={18} />
                      <span>
                        只需转发命中消息时，可以跳过 AI 生成，直接配置输出动作。已有 Prompt 会保留。
                      </span>
                    </div>
                    <button type="button" className="secondary" onClick={() => changeSkipAI(true)}>
                      跳过 AI 生成，直接输出
                    </button>
                  </div>
                  <label>
                    自定义 Prompt
                    <textarea
                      className="prompt-input"
                      rows={10}
                      value={config.prompt}
                      onChange={(e) => update({ prompt: e.target.value })}
                    />
                    <small>系统会自动附加命中消息的正文、发送人、时间与原文链接。</small>
                  </label>
                  <div className="prompt-skip-setting">
                    <label className="check">
                      <input
                        type="checkbox"
                        checked={!!config.allowSkip}
                        onChange={(e) => update({ allowSkip: e.target.checked })}
                      />
                      允许模型跳过本次处理
                    </label>
                    <small className="field-hint">
                      模型判断整批消息无需处理或信息不足时，结束本次执行，不运行输出动作。
                    </small>
                    {config.allowSkip && (
                      <div className="info-note">
                        <span>
                          系统会自动附加跳过协议：
                          <code>{'{"__skip":true,"reason":"具体跳过原因"}'}</code>
                          。正常输出无需改变格式。跳过后推进本次进度，测试不会推进正式进度。
                        </span>
                      </div>
                    )}
                  </div>
                  <label>
                    输出格式
                    <div className="segment">
                      {['text', 'markdown', 'json'].map((f) => (
                        <button
                          type="button"
                          className={config.format === f ? 'active' : ''}
                          key={f}
                          onClick={() => update({ format: f as TaskConfig['format'] })}
                        >
                          {f === 'text' ? '纯文本' : f === 'markdown' ? 'Markdown' : 'JSON'}
                        </button>
                      ))}
                    </div>
                  </label>
                  <div className="info-note">
                    <Sparkles size={18} />
                    <span>
                      无命中消息时自动跳过。JSON 输出会进行格式校验。保存后可预览完整 Prompt
                      或运行测试。
                    </span>
                  </div>
                </>
              )}
            </div>
          )}
          {tab === 3 && (
            <>
              {config.skipAI && (
                <>
                  <div className="generation-choice">
                    <div className="info-note">
                      <Send size={18} />
                      <span>
                        当前直接输出命中的消息原文，不执行 Prompt。Telegram
                        按纯文本投递，执行频次沿用基础设置。
                        {hasIntent ? '匹配阶段的 AI 意图识别仍会调用模型。' : ''}
                      </span>
                    </div>
                    <button type="button" className="secondary" onClick={() => changeSkipAI(false)}>
                      恢复 AI 生成
                    </button>
                  </div>
                  {incompatibleTemplate && (
                    <div className="error-banner" role="alert">
                      现有 Telegram 模板使用了 result JSON 字段，直接输出不提供这些字段。请改用{' '}
                      {'{{output}}'} 或其他通用变量后保存。
                    </div>
                  )}
                </>
              )}
              <p className="field-hint">
                多个动作独立投递、独立重试。未添加动作时，仅保存
                {config.skipAI ? '通知内容' : ' LLM 结果'}。
              </p>
              <section className="template-reference" aria-label="模板变量说明">
                <strong>模板变量</strong>
                <p>在 Telegram 消息内容或 HTTP 的 URL、Headers、Authorization、Body 中使用。</p>
                <dl>
                  {[
                    [
                      'output',
                      config.skipAI
                        ? '命中消息原文（含发送人、来源、UTC 时间及可用链接）'
                        : '模型输出全文',
                    ],
                    ['task', '任务名称'],
                    ['source', '来源名称'],
                    ['runId', '执行 ID'],
                    ['date', '执行创建时间（ISO 8601）'],
                    ['count', '命中消息数'],
                  ].map(([key, description]) => (
                    <div key={key}>
                      <dt>
                        <code>{'{{' + key + '}}'}</code>
                      </dt>
                      <dd>{description}</dd>
                    </div>
                  ))}
                </dl>
                {!config.skipAI && (
                  <p>
                    Telegram 消息还可用 <code>{'{{result.字段名}}'}</code> 读取模型输出的 JSON
                    字段，支持嵌套，如 <code>{'{{result.order.url}}'}</code>。默认消息内容为{' '}
                    <code>{'{{output}}'}</code>。
                  </p>
                )}
              </section>
              {config.actions.map((a, i) => (
                <div className="rule-card" key={a.id}>
                  <div className="rule-top">
                    <Send size={16} />
                    <strong>输出动作 {i + 1}</strong>
                    <label className="check push-right">
                      <input
                        type="checkbox"
                        checked={a.enabled}
                        onChange={(e) => updateAction(i, { ...a, enabled: e.target.checked })}
                      />
                      启用
                    </label>
                    <button
                      type="button"
                      className="icon-button danger"
                      aria-label="删除动作"
                      onClick={() => update({ actions: config.actions.filter((_, j) => i !== j) })}
                    >
                      <Trash2 size={16} />
                    </button>
                  </div>
                  <div className="field-row">
                    <label>
                      动作名称
                      <input
                        value={a.name}
                        onChange={(e) => updateAction(i, { ...a, name: e.target.value })}
                      />
                    </label>
                    <label>
                      类型
                      <select
                        value={a.type}
                        onChange={(e) =>
                          updateAction(i, { ...a, type: e.target.value as Action['type'] })
                        }
                      >
                        <option value="telegram">发送 Telegram 消息</option>
                        <option value="reply" disabled={config.schedule !== 'immediate'}>
                          回复原消息（立即执行）
                        </option>
                        <option value="http">HTTP API</option>
                      </select>
                    </label>
                  </div>
                  {a.type !== 'http' ? (
                    <>
                      <div className="field-row">
                        {a.type === 'reply' ? (
                          <label>
                            群聊回复位置
                            <select
                              value={a.groupReply ?? 'group'}
                              onChange={(e) =>
                                updateAction(i, {
                                  ...a,
                                  groupReply: e.target.value as Action['groupReply'],
                                })
                              }
                            >
                              <option value="group">原群 @ 发送人</option>
                              <option value="private">私聊发送人</option>
                            </select>
                            <small>使用采集账号。单聊直接回复原消息。</small>
                          </label>
                        ) : (
                          <>
                            {' '}
                            <label>
                              发送身份
                              <select
                                value={a.sender ?? 'bot'}
                                onChange={(e) =>
                                  updateAction(i, {
                                    ...a,
                                    sender: e.target.value as Action['sender'],
                                  })
                                }
                              >
                                <option value="bot">Telegram Bot</option>
                                <option value="account">当前登录账号</option>
                              </select>
                            </label>
                            <label>
                              目标会话
                              <input
                                value={a.chatId || ''}
                                onChange={(e) => updateAction(i, { ...a, chatId: e.target.value })}
                                placeholder={
                                  a.sender === 'account'
                                    ? '@用户名 / 会话 ID / me（收藏夹）'
                                    : '-100… / @channel / 用户 ID'
                                }
                              />
                            </label>
                          </>
                        )}
                        <label>
                          消息格式
                          <select
                            value={config.skipAI ? 'plain' : a.parseMode || 'plain'}
                            disabled={!!config.skipAI}
                            onChange={(e) =>
                              updateAction(i, {
                                ...a,
                                parseMode: e.target.value as Action['parseMode'],
                              })
                            }
                          >
                            <option value="plain">纯文本</option>
                            <option value="Markdown">Markdown</option>
                            <option value="HTML">HTML</option>
                          </select>
                        </label>
                      </div>
                      <label>
                        消息内容模板
                        <textarea
                          rows={4}
                          value={a.messageTemplate ?? '{{output}}'}
                          onChange={(e) => {
                            updateAction(i, { ...a, messageTemplate: e.target.value });
                            setTemplatePreview((current) => ({ ...current, [a.id]: '' }));
                          }}
                        />
                      </label>
                      <div className="times">
                        <button
                          type="button"
                          className="secondary small-button"
                          disabled={!task || previewing !== null}
                          onClick={() => void previewMessage(a)}
                        >
                          {previewing === a.id ? '正在预览…' : '使用最近结果预览'}
                        </button>
                      </div>
                      {templatePreview[a.id] && (
                        <pre className="output-block" aria-live="polite">
                          {templatePreview[a.id]}
                        </pre>
                      )}
                    </>
                  ) : (
                    <>
                      <div className="http-url">
                        <select
                          value={a.method || 'POST'}
                          onChange={(e) => updateAction(i, { ...a, method: e.target.value })}
                        >
                          {['GET', 'POST', 'PUT', 'PATCH', 'DELETE'].map((m) => (
                            <option key={m}>{m}</option>
                          ))}
                        </select>
                        <input
                          value={a.url || ''}
                          onChange={(e) => updateAction(i, { ...a, url: e.target.value })}
                          placeholder="https://example.com/webhook"
                        />
                      </div>
                      <label>
                        Authorization <span className="optional">可选</span>
                        <input
                          type="password"
                          value={a.authorization || ''}
                          onChange={(e) => updateAction(i, { ...a, authorization: e.target.value })}
                          placeholder="Bearer your-token"
                          autoComplete="new-password"
                        />
                      </label>
                      <label>
                        Headers（JSON）
                        <textarea
                          value={headerText[a.id] ?? JSON.stringify(a.headers || {}, null, 2)}
                          rows={3}
                          onChange={(e) => setHeaderText({ ...headerText, [a.id]: e.target.value })}
                        />
                      </label>
                      <label>
                        Body 模板
                        <textarea
                          value={a.body || ''}
                          rows={4}
                          onChange={(e) => updateAction(i, { ...a, body: e.target.value })}
                          placeholder={'{"output":"{{output}}", "task":"{{task}}"}'}
                        />
                      </label>
                    </>
                  )}
                </div>
              ))}
              <button
                type="button"
                className="dashed-button"
                onClick={() =>
                  update({
                    actions: [
                      ...config.actions,
                      {
                        id: crypto.randomUUID(),
                        type: 'telegram',
                        name: 'Telegram 推送',
                        enabled: true,
                        parseMode: 'plain',
                      },
                    ],
                  })
                }
              >
                <Plus size={16} />
                添加输出动作
              </button>
            </>
          )}
          <ErrorText error={error} />
        </div>
        <footer>
          <button type="button" className="secondary" onClick={onClose}>
            取消
          </button>
          <div className="footer-right">
            {tab > 0 && (
              <button type="button" className="secondary" onClick={() => setTab(tab - 1)}>
                上一步
              </button>
            )}
            {tab < 3 ? (
              <button
                type="button"
                className="primary"
                onClick={() => {
                  if (!name || !sourceId) {
                    setError('请填写任务名称并选择来源');
                    return;
                  }
                  setError('');
                  setTab(tab + 1);
                }}
              >
                下一步
              </button>
            ) : (
              <Submit busy={busy} />
            )}
          </div>
        </footer>
      </form>
    </Modal>
  );
}
