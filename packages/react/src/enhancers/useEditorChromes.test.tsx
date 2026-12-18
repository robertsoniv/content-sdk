import React from 'react';
import { expect } from 'chai';
import { render } from '@testing-library/react';
import { createSandbox } from 'sinon';
import { PagesEditor } from '@sitecore-content-sdk/content/editing';
import { useEditorChromes } from './useEditorChromes';

const Probe = ({ value }: { value: string }) => {
  useEditorChromes([value]);
  return <div>{value}</div>;
};

describe('useEditorChromes', () => {
  const sandbox = createSandbox();
  const originalRequest = window.requestAnimationFrame;
  const originalCancel = window.cancelAnimationFrame;
  const frames = new Map<number, FrameRequestCallback>();
  let nextFrame = 0;

  beforeEach(() => {
    window.requestAnimationFrame = (callback) => {
      frames.set(++nextFrame, callback);
      return nextFrame;
    };
    window.cancelAnimationFrame = (id) => frames.delete(id);
  });

  afterEach(() => {
    sandbox.restore();
    window.requestAnimationFrame = originalRequest;
    window.cancelAnimationFrame = originalCancel;
    frames.clear();
  });

  it('batches committed changes and preserves a pending refresh for remaining consumers', () => {
    sandbox.stub(PagesEditor, 'isActive').returns(true);
    const reset = sandbox.stub(PagesEditor, 'resetChromes');
    const first = render(<Probe value="loading" />);
    const second = render(<Probe value="loading" />);
    expect(frames.size).to.equal(1);
    first.unmount();
    expect(frames.size).to.equal(1);
    frames.forEach((callback) => callback(0));
    frames.clear();
    expect(reset.callCount).to.equal(1);
    second.rerender(<Probe value="loading" />);
    expect(frames.size).to.equal(0);
    second.rerender(<Probe value="ready" />);
    expect(frames.size).to.equal(1);
    second.unmount();
    expect(frames.size).to.equal(0);
  });

  it('does not schedule work outside Pages', () => {
    sandbox.stub(PagesEditor, 'isActive').returns(false);
    const view = render(<Probe value="loading" />);
    view.rerender(<Probe value="ready" />);
    expect(frames.size).to.equal(0);
    view.unmount();
  });
});
