import { render } from 'solid-js/web';
import App from './App';
import './styles/global.css';
import { installAndroidBridge } from './lib/native';
import { connectEvents } from './lib/events';

installAndroidBridge();
connectEvents();

const root = document.getElementById('root');
if (!root) throw new Error('Missing #root');

render(() => <App />, root);
