/**
 * Android WebView bridge 钩子
 *
 * 原生端通过 evaluateJavascript 调用这些全局函数，把系统事件派发给网页。
 * 这些是 PocketAgent Android App 的「系统分享 / 语音识别 / TTS 状态」回调。
 */

import { setState } from './store';
import { uploadDocument } from './api';

declare global {
  interface Window {
    __onAndroidShareText?: (text: string) => void;
    __onAndroidShareImage?: (mime: string, base64: string) => void;
    __onAndroidShareDocument?: (filename: string, base64: string) => Promise<void>;
    __onAndroidShareError?: (message: string) => void;
    __onAndroidVoiceResult?: (spoken: string) => void;
    __onAndroidTtsDone?: () => void;
    __onAndroidTtsError?: (reason: string) => void;
    __onNativeDirPicked?: (path: string) => void;
    PocketAndroid?: {
      notify?: (title: string, body: string) => void;
      speak?: (text: string) => void;
      stopSpeak?: () => void;
      startVoice?: () => void;
      pickDirectory?: () => void;
      keepAlive?: (enable: boolean) => void;
    };
    webkit?: {
      messageHandlers?: Record<
        string,
        { postMessage: (body: unknown) => void }
      >;
    };
  }
}

let inputFiller: ((text: string) => void) | null = null;
let toastFn: ((msg: string, durationMs?: number) => void) | null = null;
let ttsDoneCallbacks: (() => void)[] = [];

export function registerInputFiller(fn: (text: string) => void) {
  inputFiller = fn;
}

export function registerToast(fn: (msg: string, durationMs?: number) => void) {
  toastFn = fn;
}

export function onTtsDone(cb: () => void) {
  ttsDoneCallbacks.push(cb);
}

function toast(msg: string, durationMs?: number) {
  toastFn?.(msg, durationMs);
}

function fillInput(text: string) {
  inputFiller?.(text);
}

export function installAndroidBridge() {
  window.__onAndroidShareText = (shared: string) => {
    if (!shared) return;
    fillInput(shared);
    toast('已填入系统分享内容，按发送即可处理 ✓');
  };

  window.__onAndroidShareImage = (mime: string, base64: string) => {
    if (!mime || !base64) return;
    setState('pendingImages', (prev) => [
      ...prev,
      {
        mediaType: mime,
        base64,
        preview: `data:${mime};base64,${base64}`,
      },
    ]);
    toast('已接收系统分享图片 ✓', 3000);
  };

  window.__onAndroidShareDocument = async (
    filename: string,
    base64: string,
  ) => {
    if (!filename || !base64) return;
    toast(`正在解析 ${filename} …`, 3000);
    try {
      const blob = new Blob([
        Uint8Array.from(atob(base64), (c) => c.charCodeAt(0)),
      ]);
      const r = await uploadDocument(blob, filename);
      fillInput(
        `请帮我总结或处理文档「${filename}」：\n\n${r.text}`,
      );
      toast(`已解析 ${filename} ✓`, 3000);
    } catch (e) {
      toast(`解析失败：${(e as Error).message}`, 6000);
    }
  };

  window.__onAndroidShareError = (message: string) => {
    if (!message) return;
    toast(`分享处理失败：${message}`, 6000);
  };

  window.__onAndroidVoiceResult = (spoken: string) => {
    if (!spoken) return;
    fillInput(spoken);
  };

  window.__onAndroidTtsDone = () => {
    ttsDoneCallbacks.forEach((cb) => {
      try {
        cb();
      } catch {
        /* ignore */
      }
    });
  };

  window.__onAndroidTtsError = (reason: string) => {
    if (reason === 'missing_language') {
      toast('请安装中文（简体）语音包');
    } else {
      toast(`朗读出错：${reason}`);
    }
    ttsDoneCallbacks.forEach((cb) => {
      try {
        cb();
      } catch {
        /* ignore */
      }
    });
  };

  window.__onNativeDirPicked = (path: string) => {
    if (!path) return;
    // 派发给 vault 表单（通过自定义事件，避免循环依赖）
    window.dispatchEvent(
      new CustomEvent('pa:native-dir-picked', { detail: path }),
    );
  };
}

/** 调用原生能力（如果存在），否则 fallback 到 web 实现 */
export function nativeNotify(title: string, body: string) {
  if (window.PocketAndroid?.notify) {
    window.PocketAndroid.notify(title, body);
    return;
  }
  if (window.webkit?.messageHandlers?.notify) {
    window.webkit.messageHandlers.notify.postMessage({ title, body });
    return;
  }
  if ('Notification' in window && Notification.permission === 'granted') {
    new Notification(title, { body });
  }
}

export function nativeSpeak(text: string): boolean {
  if (window.PocketAndroid?.speak) {
    window.PocketAndroid.speak(text);
    return true;
  }
  if (window.webkit?.messageHandlers?.speak) {
    window.webkit.messageHandlers.speak.postMessage({ text });
    return true;
  }
  // Web Speech API fallback
  if ('speechSynthesis' in window) {
    const u = new SpeechSynthesisUtterance(text);
    u.lang = 'zh-CN';
    speechSynthesis.speak(u);
    return true;
  }
  return false;
}

export function nativeStopSpeak() {
  if (window.PocketAndroid?.stopSpeak) {
    window.PocketAndroid.stopSpeak();
    return;
  }
  if (window.webkit?.messageHandlers?.stopSpeak) {
    window.webkit.messageHandlers.stopSpeak.postMessage({});
    return;
  }
  if ('speechSynthesis' in window) {
    speechSynthesis.cancel();
  }
}

export function nativeStartVoice(): boolean {
  if (window.PocketAndroid?.startVoice) {
    window.PocketAndroid.startVoice();
    return true;
  }
  return false;
}

export function nativeKeepAlive(enable: boolean) {
  window.PocketAndroid?.keepAlive?.(enable);
}
