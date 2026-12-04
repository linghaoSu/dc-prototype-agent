import { describe, expect, it } from 'vitest';

import {
  canAutoRenameProjectFromPrompt,
  homeCreateProjectName,
  summarizeProjectNameFromPrompt,
} from '../../src/utils/projectName';

describe('summarizeProjectNameFromPrompt', () => {
  it('summarizes Chinese first prompts into concise project names', () => {
    expect(
      summarizeProjectNameFromPrompt('先实现一下根据项目中的第一个prompt总结项目名称，并自动更改项目名称'),
    ).toBe('自动项目命名');
  });

  it('drops common English request prefixes', () => {
    expect(
      summarizeProjectNameFromPrompt('Please build a settings page for managing desktop pets'),
    ).toBe('Settings Page Managing Desktop Pets');
  });

  it('summarizes turn-this-into prompts by the requested artifact', () => {
    expect(
      summarizeProjectNameFromPrompt(
        'Turn this into an infographic: "5 habits of effective code reviewers — read the PR description first, review tests before implementation"',
      ),
    ).toBe('Infographic 5 Habits Effective Code Reviewers');
  });

  it('ignores code blocks and links before naming', () => {
    expect(
      summarizeProjectNameFromPrompt('Create a dashboard for https://example.com\n```ts\nconst x = 1\n```'),
    ).toBe('Dashboard');
  });

  it('only allows first-prompt renaming for generated project names', () => {
    expect(
      canAutoRenameProjectFromPrompt({
        name: 'Prototype',
        metadata: { kind: 'prototype', nameSource: 'generated' },
      }),
    ).toBe(true);
    expect(
      canAutoRenameProjectFromPrompt({
        name: 'Imported Client Folder',
        metadata: { kind: 'prototype', nameSource: 'user' },
      }),
    ).toBe(false);
    expect(
      canAutoRenameProjectFromPrompt(
        {
          name: 'Turn this into an infographic: "5 habits of',
          metadata: { kind: 'prototype', nameSource: 'prompt' },
        },
        'Turn this into an infographic: "5 habits of effective code reviewers"',
      ),
    ).toBe(true);
    expect(
      canAutoRenameProjectFromPrompt(
        {
          name: 'Infographic 5 Habits Effective Code Reviewers',
          metadata: { kind: 'prototype', nameSource: 'prompt' },
        },
        'Turn this into an infographic: "5 habits of effective code reviewers"',
      ),
    ).toBe(true);
    expect(
      canAutoRenameProjectFromPrompt(
        {
          name: 'Design Router',
          metadata: { kind: 'prototype', nameSource: 'prompt' },
        },
        'Turn this into an infographic: "5 habits of effective code reviewers"',
      ),
    ).toBe(false);
    expect(canAutoRenameProjectFromPrompt({ name: 'Project', metadata: undefined })).toBe(false);
  });
});

describe('homeCreateProjectName', () => {
  it('uses the name the user typed and pins it against later auto-renames', () => {
    const created = homeCreateProjectName({
      userName: '  推理控制台原型  ',
      pluginTitle: 'Prototype',
      prompt: '这是前端已经实现的功能，基于已有内容创建原型',
    });
    expect(created).toEqual({ name: '推理控制台原型', nameSource: 'user' });
    expect(canAutoRenameProjectFromPrompt(
      { name: created.name, metadata: { kind: 'prototype', nameSource: created.nameSource } },
      '这是前端已经实现的功能，基于已有内容创建原型',
    )).toBe(false);
  });

  it('keeps the automatic name when the field is left empty', () => {
    expect(homeCreateProjectName({ userName: '   ', pluginTitle: null, prompt: 'Build a pricing page' }))
      .toEqual({ name: summarizeProjectNameFromPrompt('Build a pricing page'), nameSource: 'prompt' });
    expect(homeCreateProjectName({ userName: null, pluginTitle: 'Deck builder', prompt: 'Slides' }))
      .toEqual({ name: 'Deck builder', nameSource: 'prompt' });
    expect(homeCreateProjectName({ prompt: '', firstAttachmentName: 'brief.pdf' }))
      .toEqual({ name: 'brief.pdf', nameSource: 'prompt' });
    expect(homeCreateProjectName({ prompt: '' })).toEqual({ name: 'Untitled', nameSource: 'prompt' });
  });
});
