import { Component, onMount } from 'solid-js';
import legacyMarkup from './legacy/app.html?raw';
import legacyController from './legacy/controller.js?raw';
import './legacy/legacy.css';

/**
 * SolidJS 入口与生命周期宿主。
 *
 * 界面规范冻结在引入 SolidJS 之前的版本：旧版的样式、DOM 与控制器原样保留，
 * 避免重写产生视觉或交互偏差。旧控制器必须在 SolidJS 完成 DOM 提交后，
 * 作为经典脚本执行（旧版的内联事件处理器依赖这一全局作用域）。
 */
const App: Component = () => {
  onMount(() => {
    const script = document.createElement('script');
    script.id = 'pocketagent-legacy-controller';
    script.textContent = legacyController;
    document.body.appendChild(script);
  });

  return (
    <div
      id="pocketagent-legacy-root"
      style={{ display: 'contents' }}
      innerHTML={legacyMarkup}
    />
  );
};

export default App;
