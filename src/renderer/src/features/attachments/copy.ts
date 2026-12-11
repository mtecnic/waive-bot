// Words of the attachment chips and the preview pane, in one place.

export const ATTACH_COPY = {
  attachFile: 'Attach a file',
  preview: 'Look',
  previewOf: (name: string): string => `Look at ${name}`,
  previewTitle: (name: string): string => `Preview of ${name}`,
  previewClose: 'Close',
  previewLoading: 'Opening the file…',
  previewFailed: 'This file could not be shown.',
  previewIntro: 'This is a plain copy of what is in the file, made so it is safe to look at. Nothing in the file is run.',
  moreRows: (count: number): string => `${count.toLocaleString('en-US')} more ${count === 1 ? 'row' : 'rows'} not shown`,
  moreCols: (count: number): string => `${count.toLocaleString('en-US')} more ${count === 1 ? 'column' : 'columns'} not shown`,
  slide: (n: number): string => `Slide ${String(n)}`,
  slideNotes: 'Speaker notes',
  pictureAlt: 'A picture from the file',
  pictureUnshown: 'A picture in the file could not be shown.',
  empty: 'There is nothing in this file to show.',
} as const;
