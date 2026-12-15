import { TestBed } from '@angular/core/testing';
import { vi } from 'vitest';

import PluginInstallDetailsComponent, {
  conditionsToShow,
} from './plugin-install-details.component';
import { NotificationService } from '../notification.service';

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

  function render(inputs: Record<string, unknown>): HTMLElement {
    TestBed.configureTestingModule({
      providers: [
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

      await vi.waitFor(() => expect(success).toHaveBeenCalledWith('Message copied'));
      expect(writeText).toHaveBeenCalledWith('line one\nline two');
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
