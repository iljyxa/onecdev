import { createApp } from 'vue';
import '@ui-shared/vscode-elements';
import { loadInitialState } from '@ui-shared/api/loadInitialState';
import { MessageBus } from '@ui-shared/api/messageBus';
import type { MxlEditorStateDto } from '@ui-shared/types/mxlEditor';
import MxlEditorApp from './MxlEditorApp.vue';
import './styles.css';

const initialState = loadInitialState<MxlEditorStateDto>('mxl-editor');
const messageBus = new MessageBus();

const app = createApp(MxlEditorApp, { initialState, messageBus });
app.provide('messageBus', messageBus);
messageBus.start();
app.mount('#app');
