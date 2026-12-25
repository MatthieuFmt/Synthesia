// ============================================================================
//  Révisions du jour — PARTAGÉ : l'accueil les propose, le mode Morceau les
//  enchaîne. Croise les passages enregistrés avec le catalogue, sans DOM.
// ============================================================================

import { REVIEWS_PER_DAY } from "./song-memory.js";
import { sectionStore, songIdFromTitle } from "./song-practice.js";
import { loadSongCatalog } from "./song-library.js";

// Les passages à revoir maintenant, le plus en retard d'abord. Trois par jour au
// plus : le reste attend demain, la séance ne doit pas y passer.
export async function todayReviews() {
  const { due, doneToday } = sectionStore.reviews();
  const room = Math.max(0, REVIEWS_PER_DAY - doneToday);
  if (due.length === 0 || room === 0) return [];

  const catalog = await loadSongCatalog();
  const songs = new Map(
    catalog.filter((song) => song.file).map((song) => [songIdFromTitle(song.title), song])
  );
  return due
    .filter((review) => songs.has(review.songId)) // morceau retiré du catalogue
    .slice(0, room)
    .map((review) => {
      const song = songs.get(review.songId);
      return { ...review, songFile: song.file, songTitle: song.title };
    });
}
