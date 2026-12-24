import { createApp } from 'vue';
import '@vscode/codicons/dist/codicon.css';
import '@ui-shared/vscode-elements';
import '@ui-shared/styles/reset.css';
import { loadInitialState } from '@ui-shared/api/loadInitialState';
import { MessageBus } from '@ui-shared/api/messageBus';
import type { QueryBuilderStateDto } from '@ui-shared/types/queryBuilder';
import QueryBuilderApp from './QueryBuilderApp.vue';
import './styles.css';

const initialState = loadInitialState<QueryBuilderStateDto>('query-builder');
const messageBus = new MessageBus();

const app = createApp(QueryBuilderApp, { initialState, messageBus });
app.provide('messageBus', messageBus);
app.mount('#app');

messageBus.start();
messageBus.send({ type: 'ready' });
