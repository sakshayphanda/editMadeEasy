import { ChangeDetectionStrategy, Component, computed, inject, signal } from '@angular/core';
import { ActivatedRoute, RouterLink } from '@angular/router';
import { toSignal } from '@angular/core/rxjs-interop';
import { audioTools } from '../audio/audio-tools';
import { suiteTools, toolGroups } from '../suite/tools';
import { FormsModule } from '@angular/forms';

@Component({
  selector: 'app-home',
  imports: [RouterLink, FormsModule],
  templateUrl: './home.html',
  styleUrl: './home.scss',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class Home {
  private readonly params = toSignal(inject(ActivatedRoute).queryParamMap);
  protected readonly categories = toolGroups;
  protected readonly category = computed(() =>
    toolGroups.find((group) => group.id === this.params()?.get('category')),
  );
  protected readonly query = signal('');
  protected readonly groups = computed(() =>
    toolGroups
      .filter((group) =>
        this.category() ? group.id === this.category()?.id : !!this.query().trim(),
      )
      .map((group) => ({
        ...group,
        tools: [
          ...(group.id === 'audio' ? audioTools.map((tool) => ({ ...tool, group: 'audio' })) : []),
          ...suiteTools.filter((tool) => tool.group === group.id),
        ].filter((tool) =>
          `${tool.title} ${tool.description}`
            .toLowerCase()
            .includes(this.query().toLowerCase().trim()),
        ),
      })),
  );
  protected readonly hasResults = computed(() => this.groups().some((group) => group.tools.length));
  protected readonly count = suiteTools.length + audioTools.length;
}
