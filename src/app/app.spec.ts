import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { RouterTestingHarness } from '@angular/router/testing';
import { App } from './app';
import { routes } from './app.routes';

describe('App', () => {
  beforeEach(async () => {
    await TestBed.configureTestingModule({
      imports: [App],
      providers: [provideRouter(routes)],
    }).compileComponents();
  });

  it('should create the app', () => {
    const fixture = TestBed.createComponent(App);
    expect(fixture.componentInstance).toBeTruthy();
  });

  it('reveals category tools on hover and dismisses them with Escape', () => {
    const fixture = TestBed.createComponent(App);
    fixture.detectChanges();
    const header = fixture.nativeElement as HTMLElement;
    const dropdown = header.querySelector<HTMLElement>('#tools-audio')!;
    const category = dropdown.closest('.category-nav')!;
    expect(dropdown.hidden).toBe(true);

    category.dispatchEvent(new MouseEvent('mouseenter'));
    fixture.detectChanges();
    expect(dropdown.hidden).toBe(false);
    expect(dropdown.querySelector('a[href="/audio/compressor"]')).toBeTruthy();
    expect(dropdown.querySelector('a[href="/audio/youtube"]')).toBeTruthy();

    category.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    fixture.detectChanges();
    expect(dropdown.hidden).toBe(true);

    category.querySelector('button')!.click();
    fixture.detectChanges();
    expect(dropdown.hidden).toBe(false);
    document.body.click();
    fixture.detectChanges();
    expect(dropdown.hidden).toBe(true);
  });

  it('should render the home page', async () => {
    const harness = await RouterTestingHarness.create('/');
    expect(harness.routeNativeElement?.querySelector('h1')?.textContent).toBe('Edit Made Easy');
  });

  it('shows categories first and opens only the selected category', async () => {
    const harness = await RouterTestingHarness.create('/');
    expect(harness.routeNativeElement?.querySelectorAll('.category-card').length).toBe(4);
    expect(harness.routeNativeElement?.querySelector('[data-category="audio"] h2')).toBeNull();

    await harness.navigateByUrl('/?category=audio');
    expect(harness.routeNativeElement?.querySelector('h1')?.textContent).toBe('Audio tools');
    expect(harness.routeNativeElement?.querySelector('[data-category="audio"] h2')).toBeTruthy();
    expect(harness.routeNativeElement?.querySelector('[data-category="video"]')).toBeNull();

    await harness.navigateByUrl('/?category=pdf');
    expect(harness.routeNativeElement?.querySelector('h1')?.textContent).toBe('PDF tools');
    expect(harness.routeNativeElement?.querySelector('[data-category="audio"]')).toBeNull();
  });

  it('searches across categories from the home page', async () => {
    const harness = await RouterTestingHarness.create('/');
    const input = harness.routeNativeElement!.querySelector('input')!;
    input.value = 'trim';
    input.dispatchEvent(new Event('input'));
    harness.detectChanges();
    expect(harness.routeNativeElement?.querySelector('[data-category="audio"] h2')).toBeTruthy();
    expect(harness.routeNativeElement?.querySelector('[data-category="video"] h2')).toBeTruthy();
    expect(harness.routeNativeElement?.querySelectorAll('.category-card').length).toBe(0);
  });

  it.each(['compressor', 'volume', 'trimmer', 'denoise'])(
    'should open the audio %s tool',
    async (tool) => {
      const harness = await RouterTestingHarness.create(`/audio/${tool}`);
      expect(harness.routeNativeElement?.querySelector('input[type="file"]')).toBeTruthy();
      expect(harness.routeNativeElement?.querySelector('h1')?.textContent).toContain('Audio');
    },
  );
});
