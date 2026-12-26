import { render } from 'solid-js/web';
import App from './App';
import './styles/global.css';
import { installAndroidBridge, registerToast } from './lib/native';
import { toast } from './lib/ui';
import { connectEvents } from './lib/events';

// 原生分享桥（图片/文档/错误）通过 lib/native 的 toast() 反馈，必须接到全局 toast 容器
registerToast(toast);
installAndroidBridge();
connectEvents();

const root = document.getElementById('root');
if (!root) throw new Error('Missing #root');

render(() => <App />, root);
