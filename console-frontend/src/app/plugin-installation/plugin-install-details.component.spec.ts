import { TestBed } from '@angular/core/testing';
import { vi } from 'vitest';

import PluginInstallDetailsComponent, {
  conditionsToShow,
  installerDisplay,
} from './plugin-install-details.component';
import { NotificationService } from '../notification.service';
import { OrganizationDataService } from '../organization-data.service';

const members = [
  { userId: 'user-1', name: 'Sanne Bakker', email: 'sanne@example.org' },
  { userId: 'user-2', name: 'Omar El Amrani' },
];

describe('installerDisplay', () => {
  it('names a member, with their address', () => {
    expect(installerDisplay('user-1', members, true)).toEqual({
      kind: 'member',
      name: 'Sanne Bakker',
      email: 'sanne@example.org',
    });
  });

  it('names a member without an address', () => {
    expect(installerDisplay('user-2', members, true)).toEqual({
      kind: 'member',
      name: 'Omar El Amrani',
      email: '',
    });
  });

  it('keeps the ID of someone who left the organization', () => {
    expect(installerDisplay('user-gone', members, true)).toEqual({
      kind: 'former',
      userId: 'user-gone',
    });
  });

  // An empty list that has not loaded, or failed to, says nothing about who
  // left: the team must not be told their contact is gone.
  it('only has the ID while the member list is not in', () => {
    expect(installerDisplay('user-1', [], false)).toEqual({
      kind: 'unresolved',
      userId: 'user-1',
    });
  });

  it('is unknown when nobody was recorded', () => {
    expect(installerDisplay('', members, true)).toEqual({ kind: 'unknown' });
    expect(installerDisplay('', [], false)).toEqual({ kind: 'unknown' });
  });
});

describe('conditionsToShow', () => {
  it('keeps only the conditions that say something', () => {
    const configValid = { type: 'ConfigValid', status: 'False', message: 'MON_COUNT must be odd' };
    expect(
      conditionsToShow([
        configValid,
        { type: 'Progressing', status: 'False' },
        { type: 'Ready', status: 'True', message: '  ' },
      ]),
    ).toEqual([configValid]);
  });
});

describe('PluginInstallDetailsComponent', () => {
  const success = vi.fn();
  const error = vi.fn();

  function render(inputs: Record<string, unknown>, membersLoaded = true): HTMLElement {
    TestBed.configureTestingModule({
      providers: [
        {
          provide: OrganizationDataService,
          useValue: {
            members: () => (membersLoaded ? members : []),
            membersLoaded: () => membersLoaded,
          } as unknown as OrganizationDataService,
        },
        {
          provide: NotificationService,
          useValue: { success, error } as unknown as NotificationService,
        },
      ],
    });
    const fixture = TestBed.createComponent(PluginInstallDetailsComponent);
    Object.entries(inputs).forEach(([name, value]) => fixture.componentRef.setInput(name, value));
    fixture.detectChanges();
    return fixture.nativeElement as HTMLElement;
  }

  beforeEach(() => {
    success.mockReset();
    error.mockReset();
  });

  it('says who installed the plugin, so the team knows who to contact', () => {
    const element = render({ installedBy: 'user-1', createdAt: '2026-11-30T10:00:00Z' });

    const installer = element.querySelector('[data-testid="plugin-installer"]');
    expect(installer?.textContent).toContain('Sanne Bakker');
    expect(installer?.querySelector('a')?.getAttribute('href')).toBe('mailto:sanne@example.org');
    expect(installer?.textContent).toContain('November 30, 2026');
  });

  it('says when it was not recorded who installed the plugin', () => {
    const element = render({ createdAt: '2026-11-30T10:00:00Z' });

    expect(element.querySelector('[data-testid="plugin-installer"]')?.textContent).toContain(
      'Who installed this plugin was not recorded.',
    );
  });

  it('gives the installer ID, not "no longer a member", before the member list is in', () => {
    const element = render({ installedBy: 'user-1', createdAt: '2026-11-30T10:00:00Z' }, false);

    const text = element.querySelector('[data-testid="plugin-installer"]')?.textContent ?? '';
    expect(text).toContain('user-1');
    expect(text).not.toContain('no longer a member');
  });

  // An install the console has just sent, before the cluster hands it back.
  it('says nothing about the installer of an install not read back yet', () => {
    const element = render({ installedBy: '', createdAt: '' });

    expect(element.querySelector('[data-testid="plugin-installer"]')).toBeNull();
  });

  it('shows the full message as text, line breaks and all', () => {
    const message = `pq: password authentication failed for user "app"\n${'x'.repeat(400)}`;
    const element = render({ message: `${message}\n` });

    const detail = element.querySelector('[data-testid="plugin-status-detail"]');
    expect(detail?.textContent).toBe(message);
    // Shown as text: a plugin cannot put markup on the console's page.
    expect(detail?.children.length).toBe(0);
  });

  it('shows no message block when the installation says nothing', () => {
    const element = render({ message: '  ' });

    expect(element.querySelector('[data-testid="plugin-status-detail"]')).toBeNull();
  });

  it('lists the conditions that explain the phase', () => {
    const element = render({
      conditions: [
        {
          type: 'ConfigValid',
          status: 'False',
          reason: 'Invalid',
          message: 'MON_COUNT must be odd',
        },
        { type: 'Progressing', status: 'False' },
      ],
    });

    const items = element.querySelectorAll('[data-testid="plugin-conditions"] li');
    expect(items.length).toBe(1);
    expect(items[0].textContent?.replace(/\s+/g, ' ')).toContain(
      'ConfigValid (False, Invalid): MON_COUNT must be odd',
    );
  });

  it('copies the full message', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal('navigator', { clipboard: { writeText } });
    try {
      const element = render({ message: 'line one\nline two' });
      (element.querySelector('nldd-button') as HTMLElement).click();
      await Promise.resolve();
      await Promise.resolve();

      expect(writeText).toHaveBeenCalledWith('line one\nline two');
      expect(success).toHaveBeenCalledWith('Message copied');
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
