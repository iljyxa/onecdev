import { createApp } from 'vue';
import '@ui-shared/vscode-elements';
import { loadInitialState } from '@ui-shared/api/loadInitialState';
import { MessageBus } from '@ui-shared/api/messageBus';
import type { FormatStringStateDto } from '@ui-shared/types/formatString';
import FormatStringApp from './FormatStringApp.vue';
import './styles.css';

const initialState = loadInitialState<FormatStringStateDto>('format-string');
const messageBus = new MessageBus();

const app = createApp(FormatStringApp, { initialState, messageBus });
app.provide('messageBus', messageBus);
app.mount('#app');

messageBus.start();
messageBus.send({ type: 'ready' });
