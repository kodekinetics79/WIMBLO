import React from 'react';

// A flat mark: three strokes that meet in one line, drawn in the product colours so it
// follows the theme. It replaces the rendered 3D sculpture, which read as stock imagery.
export function BrandMark({className=''}) {
  return <span className={'brand-mark '+className}><svg viewBox="0 0 32 32" width="32" height="32" aria-hidden="true" focusable="false"><rect width="32" height="32" rx="8" className="brand-mark-field"/><path d="M7 10.5 11.5 22l4.5-8.5L20.5 22 25 10.5" className="brand-mark-stroke"/></svg></span>;
}

export default function Brand() {
  return <><BrandMark/><span className="brand-name">wimblo</span></>;
}
