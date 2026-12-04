// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, expect, it } from 'vitest';
import { AssistantMessage } from '../../src/components/AssistantMessage';
import { ProjectDocumentDeliveryCard } from '../../src/components/ProjectDocumentDeliveryCard';
import type { ChatMessage } from '@open-design/contracts';
afterEach(cleanup);

it('shows incomplete document delivery independently from a successful process without claiming delivered', () => {
  const message: ChatMessage = { id: 'doc', role: 'assistant', content: '', runId: 'run', runStatus: 'succeeded',
    projectDocumentDelivery: { runId: 'run', projectId: 'project', conversationId: 'conversation', status: 'incomplete', issues: ['unattributed_summary'] } };
  const view = render(<ProjectDocumentDeliveryCard message={message} />);
  expect(screen.getByTestId('project-document-delivery')).toHaveAttribute('data-status', 'incomplete');
  expect(screen.getByTestId('project-document-delivery')).toHaveTextContent('Delivery incomplete');
  expect(screen.getByTestId('project-document-delivery')).toHaveTextContent('docs/project.spec.html');
  expect(screen.getByTestId('project-document-delivery')).toHaveTextContent('docs/project.flow-summary.json');
  view.rerender(<ProjectDocumentDeliveryCard message={{ ...message, runStatus: 'running' }} />);
  expect(screen.queryByTestId('project-document-delivery')).toBeNull();
});

it('shows a partial verdict with the rejected sections and the files the merge wrote (H4)', () => {
  const message: ChatMessage = { id: 'doc', role: 'assistant', content: '', runId: 'run', runStatus: 'succeeded',
    projectDocumentDelivery: { runId: 'run', projectId: 'project', conversationId: 'conversation', status: 'partial', issues: ['section_rejected'],
      sections: [{ id: 'screen.order-list.fields', outcome: 'replaced' }, { id: 'screen.order-list.rules', outcome: 'rejected', issue: 'dangling_element_ref' }],
      written: ['docs/project.spec.json', 'docs/project.spec.html'] } };
  render(<ProjectDocumentDeliveryCard message={message} />);
  const card = screen.getByTestId('project-document-delivery');
  expect(card).toHaveAttribute('data-status', 'partial');
  expect(card).toHaveTextContent('Updated, 1 section(s) rejected');
  expect(screen.getByTestId('project-document-rejected-sections')).toHaveTextContent('screen.order-list.rules');
  expect(screen.getByTestId('project-document-rejected-sections')).toHaveTextContent('dangling_element_ref');
  expect(screen.getByTestId('project-document-rejected-sections')).not.toHaveTextContent('screen.order-list.fields');
  expect(card).toHaveTextContent('docs/project.spec.json');
  expect(card).not.toHaveTextContent('docs/project.flow-summary.json');
});

it('ignores old certification metadata without hiding a completed turn or its delivered files', () => {
  const message: ChatMessage = { id: 'old', role: 'assistant', content: 'Created the screen.', runId: 'run', runStatus: 'succeeded', endedAt: 12345,
    producedFiles: [{ name: 'screen.html', size: 10, mtime: 1, kind: 'html', mime: 'text/html' }] };
  const view = render(<AssistantMessage message={message} streaming={false} projectId="project" isLast />);
  expect(screen.getByTestId('artifact-card-screen.html')).toBeInTheDocument();
  const original = view.container.innerHTML;
  const retiredFields = { designGeneration: { decision: 'blocked', validation: 'old-or-invalid' },
    designGenerationTask: { status: 'blocked', latestReport: null } };
  view.rerender(<AssistantMessage message={{ ...message, ...retiredFields }} streaming={false} projectId="project" isLast />);
  expect(view.container.innerHTML).toBe(original);
  expect(screen.queryByTestId('design-generation-report')).toBeNull();
});
