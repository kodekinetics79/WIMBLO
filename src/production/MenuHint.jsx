import React from 'react';
import {screenGuide} from './screenGuide.js';
import {useWording} from './wording.jsx';

// The few words under a menu name. The button points to it as its description, so its name stays short.
export default function MenuHint({screen,id}){
 const {terms}=useWording(),hint=screenGuide(terms)[screen]?.short;
 return hint?<span id={id} className="prod-nav-hint" aria-hidden="true">{hint}</span>:null;
}
