import { Component, HostListener, signal } from '@angular/core';
import { RouterLink, RouterLinkActive, RouterOutlet } from '@angular/router';
import { suiteTools, toolGroups } from './features/suite/tools';
import { audioTools } from './features/audio/audio-tools';

@Component({
  selector: 'app-root',
  imports: [RouterOutlet, RouterLink, RouterLinkActive],
  templateUrl: './app.html',
  styleUrl: './app.scss',
})
export class App {
  protected readonly groups = toolGroups.map((group) => ({
    ...group,
    tools: [
      ...(group.id === 'audio' ? audioTools.map((tool) => ({ ...tool, group: 'audio' })) : []),
      ...suiteTools.filter((tool) => tool.group === group.id),
    ],
  }));
  protected readonly openCategory = signal<string | null>(null);

  protected closeOnFocusLeave(event: FocusEvent): void {
    if (!(event.currentTarget as HTMLElement).contains(event.relatedTarget as Node | null)) {
      this.openCategory.set(null);
    }
  }

  @HostListener('document:click', ['$event'])
  protected closeOnOutsideClick(event: MouseEvent): void {
    if (!(event.target instanceof Element) || !event.target.closest('.category-nav')) {
      this.openCategory.set(null);
    }
  }
}
