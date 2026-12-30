import * as vscode from 'vscode';
import { randomUUID } from 'crypto';
import type { DebugSources } from '../../infra/debug/DebugSources';
import type { DebugSessionState } from '../../infra/debug/DebugSessionState';
import { DebugHandoffError, DebugHandoffRegistry, type DebugHandoffGrant } from '../../infra/debug/DebugHandoffRegistry';
import type { DebugBreakpoints } from './DebugBreakpoints';

export interface ManualDebugSession {
  session: vscode.DebugSession;
  sources: DebugSources;
  state: DebugSessionState;
  breakpoints: DebugBreakpoints;
}

export interface DebugHandoffOwnerHandlers {
  onGrant(session: vscode.DebugSession): void;
  onRevoke(sessionId: string): Promise<void> | void;
}

export interface DebugHandoffRequest {
  code: string;
  expiresInSeconds: number;
}

export interface DebugHandoffRegistration {
  request(): DebugHandoffRequest;
  release(sessionId: string): void;
  dispose(): void;
}

export interface DebugHandoffHost {
  register(handlers: DebugHandoffOwnerHandlers): DebugHandoffRegistration;
}

export interface DebugHandoffPendingView {
  code: string;
  expiresAt: number;
}

interface Owner {
  readonly ownerId: string;
  readonly handlers: DebugHandoffOwnerHandlers;
  active: boolean;
}

export class DebugHandoffCoordinator implements DebugHandoffHost, vscode.Disposable {
  private readonly owners = new Map<string, Owner>();
  private readonly revoking = new Set<string>();
  private readonly subscription: vscode.Disposable;
  private disposed = false;

  constructor(
    private readonly getManual: (sessionId: string) => ManualDebugSession | undefined,
    private readonly resolveManual: (active: vscode.DebugSession | undefined) => ManualDebugSession | undefined,
    private readonly registry: DebugHandoffRegistry = new DebugHandoffRegistry(),
    private readonly diagnostics?: Pick<vscode.OutputChannel, 'appendLine'>,
  ) {
    this.subscription = vscode.debug.onDidTerminateDebugSession(session => {
      void this.handleSessionTerminated(session.id);
    });
  }

  private log(message: string): void {
    this.diagnostics?.appendLine(`[handoff] ${message}`);
  }

  register(handlers: DebugHandoffOwnerHandlers): DebugHandoffRegistration {
    const ownerId = randomUUID();
    const owner: Owner = { ownerId, handlers, active: true };
    this.owners.set(ownerId, owner);
    this.log('Владелец управления отладкой зарегистрирован');
    return {
      request: () => {
        if (!owner.active) {
          throw new Error('Регистрация владельца передачи отладки закрыта');
        }
        const pending = this.registry.request(ownerId);
        this.log('Создана заявка на передачу отладки');
        return { code: pending.code, expiresInSeconds: Math.ceil(this.registry.ttlMs / 1000) };
      },
      release: sessionId => {
        const grant = this.registry.grantForSession(sessionId);
        if (grant?.ownerId === ownerId) {
          this.registry.revoke(sessionId);
          this.log('Выдача управления отладкой снята владельцем');
        }
      },
      dispose: () => {
        if (!owner.active) {
          return;
        }
        owner.active = false;
        this.owners.delete(ownerId);
        this.registry.revokeOwner(ownerId);
        this.log('Владелец управления отладкой отключён');
      },
    };
  }

  listPending(): readonly DebugHandoffPendingView[] {
    return this.registry.pending().map(item => ({ code: item.code, expiresAt: item.expiresAt }));
  }

  grant(session: vscode.DebugSession, code: string): Promise<void> {
    return Promise.resolve().then(() => { this.performGrant(session, code); });
  }

  private performGrant(session: vscode.DebugSession, code: string): void {
    const manual = this.getManual(session.id);
    if (!manual) {
      this.log('Отклонена выдача управления: сеанс не является ручным');
      throw new Error('Сеанс отладки не является ручным');
    }
    if (this.revoking.has(session.id)) {
      this.log('Выдача управления отладкой отклонена: сеанс ещё освобождается');
      throw new DebugHandoffError('HANDOFF_CONFLICT', 'Сеанс отладки ещё освобождается');
    }
    let grant: DebugHandoffGrant;
    try {
      grant = this.registry.grant(code, session.id);
    } catch (error) {
      this.log('Выдача управления отладкой отклонена реестром');
      throw error;
    }
    const owner = this.owners.get(grant.ownerId);
    if (!owner) {
      this.registry.revoke(session.id);
      this.log('Выдача управления отладкой отменена: владелец не найден');
      throw new DebugHandoffError('HANDOFF_NOT_FOUND', 'Владелец заявки на передачу отладки не подключён');
    }
    try {
      owner.handlers.onGrant(session);
    } catch (error) {
      this.registry.revoke(session.id);
      this.log('Выдача управления отладкой отменена из-за ошибки владельца');
      throw error;
    }
    this.log(`Управление отладкой передано владельцу ${grant.ownerId}`);
  }

  currentHandoffAvailability(): 'none' | 'available' | 'granted' {
    const manual = this.resolveManual(vscode.debug.activeDebugSession);
    if (!manual || this.revoking.has(manual.session.id)) {
      return 'none';
    }
    return this.registry.grantForSession(manual.session.id) ? 'granted' : 'available';
  }

  async handOffCurrent(): Promise<void> {
    const manual = this.resolveManual(vscode.debug.activeDebugSession);
    if (!manual) {
      await vscode.window.showInformationMessage('Нет активного ручного сеанса отладки для передачи агенту');
      return;
    }
    const pending = this.listPending();
    if (!pending.length) {
      await vscode.window.showInformationMessage('Нет ожидающих заявок на передачу отладки агенту');
      return;
    }
    const items = pending.map(item => ({
      label: `Код: ${item.code}`,
      description: `Действует до ${new Date(item.expiresAt).toLocaleTimeString()}`,
      code: item.code,
    }));
    const picked = await vscode.window.showQuickPick(items, {
      title: 'Передать управление отладкой агенту',
      placeHolder: 'Выберите код заявки',
    });
    if (!picked) {
      return;
    }
    try {
      await this.grant(manual.session, picked.code);
    } catch {
      await vscode.window.showErrorMessage('Не удалось передать управление отладкой агенту');
      return;
    }
    await vscode.window.showInformationMessage('Управление отладкой передано агенту');
  }

  async revokeCurrent(): Promise<void> {
    const manual = this.resolveManual(vscode.debug.activeDebugSession);
    if (!manual) {
      await vscode.window.showInformationMessage('Нет активного ручного сеанса отладки');
      return;
    }
    if (!this.registry.grantForSession(manual.session.id)) {
      await vscode.window.showInformationMessage('Управление отладкой агента не передано');
      return;
    }
    await this.revoke(manual.session.id);
    await vscode.window.showInformationMessage('Управление отладкой возвращено пользователю');
  }

  async revoke(sessionId: string): Promise<void> {
    const grant = this.registry.revoke(sessionId);
    if (!grant) {
      return;
    }
    this.log(`Управление отладкой отозвано для сеанса ${sessionId}`);
    const owner = this.owners.get(grant.ownerId);
    if (!owner) {
      return;
    }
    this.revoking.add(sessionId);
    try {
      await owner.handlers.onRevoke(sessionId);
    } catch {
      this.log('Ошибка владельца при отзыве управления отладкой');
    } finally {
      this.revoking.delete(sessionId);
    }
  }

  async handleSessionTerminated(sessionId: string): Promise<void> {
    await this.revoke(sessionId);
  }

  dispose(): void {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    this.subscription.dispose();
    for (const owner of this.owners.values()) {
      owner.active = false;
      this.registry.revokeOwner(owner.ownerId);
    }
    this.owners.clear();
    this.log('Координатор передачи отладки остановлен');
  }
}
