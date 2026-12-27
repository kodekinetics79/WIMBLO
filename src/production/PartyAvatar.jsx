import React from 'react';
import './PartyAvatar.css';

// Initials for the avatar mark. Parenthetical qualifiers are ignored; a person uses the first and last word,
// an organization the first two, and a one-word name its first two letters.
export function partyInitials(name,partyType){
 const words=String(name||'').replace(/\([^)]*\)/g,' ').split(/\s+/).map(word=>Array.from(word).filter(char=>/[\p{L}\p{N}]/u.test(char)).join('')).filter(Boolean);
 if(!words.length)return '?';
 const chars=word=>Array.from(word);
 if(words.length===1)return chars(words[0]).slice(0,2).join('').toUpperCase();
 const first=chars(words[0])[0],second=chars(partyType==='person'?words[words.length-1]:words[1])[0];
 return (first+second).toUpperCase();
}

export default function PartyAvatar({party,size='small'}){
 return <span className={`party-avatar party-avatar-${size} party-avatar-${party.partyType==='person'?'person':'organization'}`} aria-hidden="true">{partyInitials(party.displayName,party.partyType)}</span>;
}

