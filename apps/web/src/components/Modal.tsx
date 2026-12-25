import { Component, Show, createSignal, onMount } from 'solid-js';
import type { ModalSpec } from '../lib/ui';

const Modal: Component<{
  spec: ModalSpec;
  onClose: (result: string | boolean | null) => void;
}> = (props) => {
  const [inputVal, setInputVal] = createSignal(props.spec.defaultVal || '');
  let inputRef: HTMLInputElement | undefined;

  onMount(() => {
    if (props.spec.kind === 'prompt') {
      inputRef?.focus();
      inputRef?.select();
    }
  });

  const handleKey = (e: KeyboardEvent) => {
    if (e.key === 'Escape') props.onClose(null);
    if (e.key === 'Enter' && props.spec.kind === 'prompt') {
      props.onClose(inputVal());
    }
  };

  return (
    <div class="modal-mask" onClick={() => props.onClose(null)} onKeyDown={handleKey}>
      <div class="modal" onClick={(e) => e.stopPropagation()}>
        <h3>{props.spec.title}</h3>
        <Show when={props.spec.body}>
          <div class="body">{props.spec.body}</div>
        </Show>
        <Show when={props.spec.kind === 'prompt'}>
          <input
            ref={inputRef}
            type="text"
            value={inputVal()}
            onInput={(e) => setInputVal(e.currentTarget.value)}
            placeholder={props.spec.desc}
          />
        </Show>
        <div class="actions">
          <Show when={props.spec.kind === 'confirm'}>
            <button class="btn" onClick={() => props.onClose(false)}>取消</button>
            <button class="btn primary" onClick={() => props.onClose(true)}>确认</button>
          </Show>
          <Show when={props.spec.kind === 'alert'}>
            <button class="btn primary" onClick={() => props.onClose(null)}>知道了</button>
          </Show>
          <Show when={props.spec.kind === 'prompt'}>
            <button class="btn" onClick={() => props.onClose(null)}>取消</button>
            <button class="btn primary" onClick={() => props.onClose(inputVal())}>确定</button>
          </Show>
        </div>
      </div>
    </div>
  );
};

export default Modal;
