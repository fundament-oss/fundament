import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Location } from '@angular/common';
import { TestBed } from '@angular/core/testing';
import { provideRouter, Router } from '@angular/router';
import UnavailableComponent from './unavailable';
/** The page as the test sees it: its retry, and whether one is out. */
interface Retrying {
  retry(): Promise<void>;
  retrying(): boolean;
}

describe('UnavailableComponent', () => {
  let page: Retrying;
  let navigate: ReturnType<typeof vi.spyOn>;
  let path: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    TestBed.configureTestingModule({
      imports: [UnavailableComponent],
      providers: [provideRouter([])],
    });
    navigate = vi.spyOn(TestBed.inject(Router), 'navigateByUrl').mockResolvedValue(true);
    path = vi.spyOn(TestBed.inject(Location), 'path');
    page = TestBed.createComponent(UnavailableComponent).componentInstance as unknown as Retrying;
  });

  it('asks again for the page that was asked for', async () => {
    path.mockReturnValue('/racks?dc=ams');

    await page.retry();

    expect(navigate).toHaveBeenCalledWith('/racks?dc=ams', {
      onSameUrlNavigation: 'reload',
      replaceUrl: true,
    });
  });

  it('goes to the start page when opened by its own address', async () => {
    path.mockReturnValue('/unavailable');

    await page.retry();

    expect(navigate).toHaveBeenCalledWith('/', expect.anything());
  });

  it('does not ask twice while a retry is out', async () => {
    path.mockReturnValue('/racks?dc=ams');
    let answer!: (done: boolean) => void;
    navigate.mockReturnValue(
      new Promise<boolean>((resolve) => {
        answer = resolve;
      }),
    );

    const first = page.retry();
    await page.retry();
    expect(navigate).toHaveBeenCalledOnce();
    expect(page.retrying()).toBe(true);

    answer(true);
    await first;
    expect(page.retrying()).toBe(false);
  });

  it('is ready for another go after a navigation that errors', async () => {
    path.mockReturnValue('/racks?dc=ams');
    navigate.mockRejectedValue(new Error('Failed to fetch dynamically imported module'));

    await expect(page.retry()).resolves.toBeUndefined();
    expect(page.retrying()).toBe(false);
  });
});
