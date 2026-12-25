import { Component, For, Show } from 'solid-js';
import { ToastItem } from '../lib/ui';

const Toast: Component<{ items: ToastItem[] }> = (props) => {
  return (
    <div class="toast-box">
      <For each={props.items}>
        {(item) => <div class="toast">{item.msg}</div>}
      </For>
    </div>
  );
};

export default Toast;
