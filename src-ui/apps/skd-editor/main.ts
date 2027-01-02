import { createApp } from 'vue';
import '@ui-shared/vscode-elements';
import { loadInitialState } from '@ui-shared/api/loadInitialState';
import { MessageBus } from '@ui-shared/api/messageBus';
import type { SkdEditorStateDto } from '@ui-shared/types/skdEditor';
import SkdEditorApp from './SkdEditorApp.vue';
import './styles.css';

const initialState = loadInitialState<SkdEditorStateDto>('skd-editor');
const messageBus = new MessageBus();

const app = createApp(SkdEditorApp, { initialState, messageBus });
app.provide('messageBus', messageBus);
app.mount('#app');

messageBus.start();
messageBus.send({ type: 'ready' });
