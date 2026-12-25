'use client';
/** Author: Roberto Martin — www.getconnection.us */
import { useEffect } from 'react';

/** "Back" after signing out may restore a stored copy of an admin page; asking the server again sends the visitor to login. */
export function ReloadOnRestore() {
  useEffect(() => {
    const restored = (event: PageTransitionEvent): void => {
      if (event.persisted) window.location.reload();
    };
    window.addEventListener('pageshow', restored);
    return () => window.removeEventListener('pageshow', restored);
  }, []);
  return null;
}
