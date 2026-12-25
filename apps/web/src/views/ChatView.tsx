import { Component, For, Show, createSignal, createEffect, onCleanup } from 'solid-js';
import { state, setState } from '../lib/store';
import { api, uploadDocument } from '../lib/api';
import { toast, renderMarkdown, uiConfirm } from '../lib/ui';
import { nativeSpeak, nativeStopSpeak, nativeStartVoice, onTtsDone } from '../lib/native';
import { registerInputFiller } from '../lib/native';
import type { Message } from '../lib/types';

const ChatView: Component = () => {
  const [inputText, setInputText] = createSignal('');
  const [isSpeaking, setIsSpeaking] = createSignal(false);
  const [isListening, setIsListening] = createSignal(false);
  let messagesEndRef: HTMLDivElement | undefined;
  let inputRef: HTMLTextAreaElement | undefined;
  let fileInputRef: HTMLInputElement | undefined;

  const messages = () => state.messagesByThread[state.activeThread] || [];
  const streamingText = () => state.streamingByThread[state.activeThread] || '';
  const thinkingText = () => state.thinkingByThread[state.activeThread] || '';
  const isSending = () => state.sendingThreads.includes(state.activeThread);
  const isRunning = () => state.runningThreads.includes(state.activeThread);

  // 注册输入填充器（Android bridge / voice result）
  registerInputFiller((text) => {
    setInputText(text);
    inputRef?.focus();
  });

  // TTS 完成回调
  onTtsDone(() => setIsSpeaking(false));

  // 自动滚动到底部
  createEffect(() => {
    messages();
    streamingText();
    queueMicrotask(() => {
      messagesEndRef?.scrollIntoView({ behavior: 'smooth' });
    });
  });

  // 加载当前会话历史
  createEffect(async () => {
    const thread = state.activeThread;
    try {
      const data = await api<{ messages: Message[] }>(`/sync?thread=${encodeURIComponent(thread)}`);
      setState('messagesByThread', thread, data.messages || []);
    } catch {
      /* ignore */
    }
  });

  const sendMessage = async () => {
    const text = inputText().trim();
    if (!text && state.pendingImages.length === 0) return;

    const thread = state.activeThread;
    const userMsg: Message = { role: 'user', content: text, ts: Date.now() };

    setState('messagesByThread', thread, (prev) => [...(prev || []), userMsg]);
    setState('sendingThreads', (prev) => [...prev, thread]);
    setInputText('');

    try {
      const body: Record<string, unknown> = { text, thread };
      if (state.pendingImages.length > 0) {
        body.images = state.pendingImages.map((img) => ({
          mediaType: img.mediaType,
          base64: img.base64,
        }));
        setState('pendingImages', []);
      }
      await api('/ingest', { method: 'POST', body: JSON.stringify(body) });
    } catch (e) {
      toast(`发送失败：${(e as Error).message}`);
    } finally {
      setState('sendingThreads', (prev) => prev.filter((t) => t !== thread));
    }
  };

  const handleKeyDown = (e: KeyboardEvent) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
      e.preventDefault();
      sendMessage();
    }
  };

  const handleFiles = async (files: FileList | null) => {
    if (!files || files.length === 0) return;
    const file = files[0];
    const ext = file.name.split('.').pop()?.toLowerCase() || '';

    // 图片：直接读 base64
    if (file.type.startsWith('image/')) {
      const reader = new FileReader();
      reader.onload = () => {
        const dataUrl = reader.result as string;
        const base64 = dataUrl.split(',')[1];
        setState('pendingImages', (prev) => [
          ...prev,
          { mediaType: file.type, base64, preview: dataUrl },
        ]);
      };
      reader.readAsDataURL(file);
      return;
    }

    // 文档：调 /upload-doc 解析
    if (['pdf', 'docx', 'xlsx', 'pptx'].includes(ext)) {
      toast(`正在解析 ${file.name} …`);
      try {
        const r = await uploadDocument(file, file.name);
        setInputText((prev) => prev + `\n请帮我总结或处理文档「${file.name}」：\n\n${r.text}`);
        toast(`已解析 ${file.name} ✓`);
      } catch (e) {
        toast(`解析失败：${(e as Error).message}`);
      }
      return;
    }

    toast(`暂不支持的文件类型：${ext}`);
  };

  const removeImage = (idx: number) => {
    setState('pendingImages', (prev) => prev.filter((_, i) => i !== idx));
  };

  const speakMessage = (content: string) => {
    if (isSpeaking()) {
      nativeStopSpeak();
      setIsSpeaking(false);
      return;
    }
    const plain = content.replace(/[#*`[\]()]/g, '').slice(0, 500);
    nativeSpeak(plain);
    setIsSpeaking(true);
  };

  const toggleVoice = () => {
    if (isListening()) {
      setIsListening(false);
      return;
    }
    const ok = nativeStartVoice();
    if (!ok) {
      toast('当前环境不支持语音输入');
      return;
    }
    setIsListening(true);
  };

  const exportMarkdown = async () => {
    try {
      const data = await api<{ markdown: string }>(`/sessions/${encodeURIComponent(state.activeThread)}/export`);
      const blob = new Blob([data.markdown], { type: 'text/markdown' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `${state.activeThread}-${new Date().toISOString().slice(0, 10)}.md`;
      a.click();
      URL.revokeObjectURL(url);
      toast('已导出 Markdown');
    } catch (e) {
      toast(`导出失败：${(e as Error).message}`);
    }
  };

  return (
    <div style={{ display: 'flex', 'flex-direction': 'column', height: '100%' }}>
      {/* 消息列表 */}
      <div style={{ flex: 1, 'overflow-y': 'auto', padding: '16px' }}>
        <Show when={messages().length === 0 && !streamingText()}>
          <div style={{ 'text-align': 'center', color: 'var(--muted)', 'margin-top': '60px' }}>
            <div style={{ 'font-size': '48px', 'margin-bottom': '12px' }}>🦀</div>
            <div style={{ 'font-size': '14px' }}>开始与 PocketAgent 对话</div>
            <div style={{ 'font-size': '12px', 'margin-top': '4px' }}>
              支持图片、文档、语音输入，可切换模型与知识库
            </div>
          </div>
        </Show>

        <For each={messages()}>
          {(msg) => (
            <MessageBubble
              msg={msg}
              onSpeak={() => speakMessage(msg.content)}
              isSpeaking={isSpeaking()}
            />
          )}
        </For>

        <Show when={thinkingText()}>
          <div class="card" style={{ 'margin-bottom': '12px', 'font-size': '12.5px', color: 'var(--muted)' }}>
            <div style={{ 'font-weight': 600, 'margin-bottom': '4px' }}>思考中…</div>
            <div class="md-body" innerHTML={renderMarkdown(thinkingText())} />
          </div>
        </Show>

        <Show when={streamingText()}>
          <div class="card" style={{ 'margin-bottom': '12px' }}>
            <div class="md-body" innerHTML={renderMarkdown(streamingText())} />
            <div style={{ 'font-size': '11px', color: 'var(--muted)', 'margin-top': '4px' }}>▍ 正在生成…</div>
          </div>
        </Show>

        <div ref={messagesEndRef} />
      </div>

      {/* 待发送图片预览 */}
      <Show when={state.pendingImages.length > 0}>
        <div style={{ padding: '8px 16px', 'border-top': '1px solid var(--border)', display: 'flex', gap: '8px', 'overflow-x': 'auto' }}>
          <For each={state.pendingImages}>
            {(img, idx) => (
              <div style={{ position: 'relative', 'flex-shrink': 0 }}>
                <img src={img.preview} style={{ width: '60px', height: '60px', 'object-fit': 'cover', 'border-radius': 'var(--radius-sm)' }} />
                <button
                  style={{
                    position: 'absolute',
                    top: '-6px',
                    right: '-6px',
                    width: '18px',
                    height: '18px',
                    'border-radius': '50%',
                    background: 'var(--danger)',
                    color: '#fff',
                    'font-size': '11px',
                    'line-height': 1,
                  }}
                  onClick={() => removeImage(idx())}
                >
                  ×
                </button>
              </div>
            )}
          </For>
        </div>
      </Show>

      {/* 输入区 */}
      <div style={{ 'border-top': '1px solid var(--border)', padding: '12px 16px', background: 'var(--bg-elev)' }}>
        <div style={{ display: 'flex', gap: '8px', 'align-items': 'flex-end' }}>
          <button class="icon-btn" onClick={() => fileInputRef?.click()} title="附件">
            📎
          </button>
          <input
            ref={fileInputRef}
            type="file"
            accept="image/*,.pdf,.docx,.xlsx,.pptx"
            style={{ display: 'none' }}
            onChange={(e) => handleFiles(e.currentTarget.files)}
          />

          <button
            class={`icon-btn ${isListening() ? 'active' : ''}`}
            onClick={toggleVoice}
            title="语音输入"
          >
            {isListening() ? '⏹' : '🎤'}
          </button>

          <textarea
            ref={inputRef}
            value={inputText()}
            onInput={(e) => setInputText(e.currentTarget.value)}
            onKeyDown={handleKeyDown}
            placeholder="输入消息，Enter 发送，Shift+Enter 换行"
            rows={1}
            style={{
              flex: 1,
              resize: 'none',
              'min-height': '36px',
              'max-height': '120px',
              'line-height': 1.5,
            }}
          />

          <button
            class="btn primary"
            onClick={sendMessage}
            disabled={isSending() || (!inputText().trim() && state.pendingImages.length === 0)}
          >
            {isSending() ? '发送中…' : '发送'}
          </button>
        </div>

        <div style={{ display: 'flex', gap: '8px', 'margin-top': '8px', 'font-size': '11px', color: 'var(--muted)' }}>
          <button class="btn ghost sm" onClick={exportMarkdown}>导出 MD</button>
          <Show when={isRunning()}>
            <span class="badge primary">任务进行中</span>
          </Show>
        </div>
      </div>
    </div>
  );
};

const MessageBubble: Component<{
  msg: Message;
  onSpeak: () => void;
  isSpeaking: boolean;
}> = (props) => {
  const isUser = () => props.msg.role === 'user';
  const isSystem = () => props.msg.role === 'system';

  return (
    <div
      style={{
        display: 'flex',
        'justify-content': isUser() ? 'flex-end' : 'flex-start',
        'margin-bottom': '12px',
      }}
    >
      <div
        class="card"
        style={{
          'max-width': 'min(720px, 85%)',
          background: isUser() ? 'var(--primary-bg)' : 'var(--bg-elev)',
          'border-color': isUser() ? 'var(--primary)' : 'var(--border)',
        }}
      >
        <Show when={!isSystem()}>
          <div style={{ 'font-size': '11px', color: 'var(--muted)', 'margin-bottom': '4px', display: 'flex', 'justify-content': 'space-between', 'align-items': 'center' }}>
            <span>{isUser() ? '我' : '🦀 PocketAgent'}</span>
            <Show when={!isUser()}>
              <button class="icon-btn sm" style={{ width: '20px', height: '20px', 'font-size': '11px' }} onClick={props.onSpeak} title="朗读">
                {props.isSpeaking ? '⏹' : '🔊'}
              </button>
            </Show>
          </div>
        </Show>
        <div class="md-body" innerHTML={renderMarkdown(props.msg.content)} />
        <Show when={props.msg.ts}>
          <div style={{ 'font-size': '10px', color: 'var(--muted)', 'margin-top': '6px', 'text-align': 'right' }}>
            {new Date(props.msg.ts!).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })}
          </div>
        </Show>
      </div>
    </div>
  );
};

export default ChatView;
