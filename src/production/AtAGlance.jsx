import React from 'react';
import {niceCeiling} from './performanceData.js';
import './PerformanceDashboard.css';

// The chart shapes for "At a glance" on Home, in the styles of the other charts there. Each is one series, so the words
// beside a bar carry its value and nothing depends on colour.
const share=(part,whole)=>whole>0?Math.min(100,part/whole*100):0;

// One row per thing. A bar is measured against its own limit (places at an event), or else against the longest row.
export function bars(rows){
 const longest=Math.max(0,...rows.map(row=>row.amount));
 return <ul className="perf-rows">{rows.map(row=><li key={row.key}>
  <div className="perf-row-head"><strong>{row.open?<button type="button" className="perf-link" onClick={row.open}>{row.name}</button>:row.name}</strong><span>{row.value}</span></div>
  <div className="perf-track" aria-hidden="true"><span className="perf-fill" style={{width:`${share(row.amount,row.of??longest)}%`}}/></div>
  {row.detail?<p>{row.detail}</p>:null}
 </li>)}</ul>;
}

// Columns by month: a sentence on hover or focus, and the same figures as a table.
export function monthColumns(points,heading,number){
 const most=Math.max(...points.map(point=>point.amount)),nice=niceCeiling(most);
 // These steps go from 2 to 5, which would leave 22 hours drawn on a scale of 50; half of that still holds it.
 const ceiling=nice/2>=most?nice/2:nice;
 return <>
  <div className="perf-plot">
   <div className="perf-axis" aria-hidden="true"><span>{number(ceiling)}</span><span>{number(ceiling/2)}</span><span>{number(0)}</span></div>
   <ol className="perf-months">{points.map(point=><li className="perf-month" key={point.key} tabIndex={0}>
    <span className="perf-bars" aria-hidden="true"><span className="perf-bar perf-current" style={{height:`${share(point.amount,ceiling)}%`}}/></span>
    <span className="perf-month-label" aria-hidden="true">{point.label}</span>
    <span className="perf-tip">{`${point.full}: ${point.text}`}</span>
   </li>)}</ol>
  </div>
  <details className="perf-table"><summary>Show as a table</summary>
   <table><thead><tr><th scope="col">Month</th><th scope="col">{heading}</th></tr></thead>
    <tbody>{points.map(point=><tr key={point.key}><th scope="row">{point.full}</th><td>{point.text}</td></tr>)}</tbody></table>
  </details>
 </>;
}
