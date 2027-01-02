import { createApp } from 'vue';
import '@ui-shared/vscode-elements';
import { loadInitialState } from '@ui-shared/api/loadInitialState';
import { MessageBus } from '@ui-shared/api/messageBus';
import type { FormEditorStateDto } from '@ui-shared/types/formEditor';
import FormEditorApp from './FormEditorApp.vue';
import './styles.css';

const initialState = loadInitialState<FormEditorStateDto>('form-editor');
const messageBus = new MessageBus();

const app = createApp(FormEditorApp, { initialState, messageBus });
app.provide('messageBus', messageBus);
app.mount('#app');

messageBus.start();
messageBus.send({ type: 'ready' });
