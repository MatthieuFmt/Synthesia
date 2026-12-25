// ============================================================================
//  Panneau « Ta séance du jour » de l'accueil
//
//  Dès l'ouverture de l'application : la séance composée par le professeur
//  (`training-coach.js`) pour le temps dont l'utilisateur dispose, bloc par
//  bloc, avec ce qui est déjà fait coché en vert. Ce panneau ne décide rien —
//  il lit le coach et le journal de F3, et n'écrit jamais. L'écran Programme
//  reste l'endroit où l'on règle la durée ; ici on ne fait que voir et
//  démarrer.
//
//  Même contrat que le panneau MIDI de l'accueil : créé à chaque retour,
//  `dispose()` à chaque départ — l'accueil étant reconstruit après chaque
//  séance, l'état « fait / à faire » est toujours recalculé à jour.
// ============================================================================

import { planDay } from "./training-coach.js";
import { createTrainingStore } from "./training-program.js";
import { sharedProgressStore } from "./progress/store.js";
import { todayReviews } from "./song-reviews.js";

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

export function createTodayPanel({ features, onOpen, onSettings, signal }) {
  const titles = new Map(features.map((feature) => [feature.id, feature.title]));

  const store = createTrainingStore();
  const progress = sharedProgressStore();

  const plan = planDay(
    features.map((feature) => feature.id),
    progress.log(),
    { dailyMinutes: store.dailyMinutes }
  );

  const element = el("section", "today");
  element.setAttribute("aria-label", "Ta séance du jour");

  // ---- En-tête : ce qu'on va faire, et en combien de temps ----
  const head = el("div", "today-head");
  const heading = el("div", "today-heading");
  heading.append(
    el("h2", "today-title", "Ta séance du jour"),
    el(
      "span",
      "today-date",
      new Date().toLocaleDateString("fr-FR", { weekday: "long", day: "numeric", month: "long" })
    )
  );
  head.append(heading, el("span", "today-budget", `${plan.dailyMinutes} min`));
  element.appendChild(head);

  // Les anciens passages d'abord, à froid : c'est ce qui dit s'ils tiennent.
  const reviews = el("div", "today-reviews");
  reviews.hidden = true;
  element.appendChild(reviews);
  todayReviews().then((items) => {
    if (signal.aborted || items.length === 0) return;
    renderReviews(reviews, items, onOpen, signal);
  });

  if (plan.blocks.length === 0) {
    element.appendChild(
      el("p", "today-empty", "Aucune fonctionnalité disponible pour composer une séance.")
    );
    return { element, dispose: () => progress.flush() };
  }

  // ---- Les blocs, dans l'ordre du cours ----
  const list = el("ol", "today-list");
  plan.blocks.forEach((block, index) => {
    list.appendChild(renderBlock(block, index + 1, titles, onOpen, signal));
  });
  element.appendChild(list);

  // ---- Où on en est ----
  const footer = el("div", "today-footer");
  if (plan.complete) {
    footer.appendChild(
      el("p", "today-alldone", "Séance terminée. Bravo — à demain !")
    );
  } else {
    const next = plan.nextBlock;
    const go = el("button", "btn today-go");
    go.type = "button";
    // « Continuer » dès qu'un bloc a été entamé, même si aucun n'est fini :
    // reprendre un bloc commencé n'est pas commencer la séance.
    const begun = plan.doneCount > 0 || plan.blocks.some((block) => block.started);
    go.textContent = begun
      ? `Continuer · ${next.label}`
      : `Commencer · ${next.label}`;
    go.addEventListener("click", () => onOpen(next.featureId), { signal });
    footer.appendChild(go);
    footer.appendChild(
      el(
        "p",
        "today-count",
        `${plan.doneCount} bloc${plan.doneCount > 1 ? "s" : ""} sur ${plan.blocks.length}` +
          ` · ${plan.remainingMinutes} min restantes`
      )
    );
  }
  element.appendChild(footer);

  // ---- Le seul réglage : la durée ----
  const settings = el("button", "today-settings");
  settings.type = "button";
  settings.textContent = store.configured
    ? "Changer la durée de ma séance"
    : `Séance de ${plan.dailyMinutes} min par jour — changer`;
  settings.addEventListener("click", () => onSettings(), { signal });
  element.appendChild(settings);

  return {
    element,
    dispose() {
      progress.flush();
    },
  };
}

// Ce que la ligne annonce à droite. Un bloc ne se coche qu'une fois sa durée
// réellement pratiquée (plan/04 § 7) : tant qu'il est en route, on montre le
// chemin parcouru plutôt qu'une simple durée.
function blockMeta(block) {
  if (block.done) return "Fait";
  if (block.started) return `${block.practicedMinutes} / ${block.minutes} min`;
  return `${block.minutes} min`;
}

function renderReviews(box, items, onOpen, signal) {
  box.appendChild(el("h3", "today-reviews-title", "À rejouer de mémoire, avant de commencer"));
  for (const item of items) {
    const button = el("button", "today-item-btn");
    button.type = "button";
    const text = el("span", "today-item-text");
    text.append(
      el("span", "today-item-title", item.title),
      el("span", "today-item-slot", item.songTitle)
    );
    button.append(text);
    button.addEventListener(
      "click",
      () => onOpen("song", { songFile: item.songFile, reviewSection: item.sectionId }),
      { signal }
    );
    box.appendChild(button);
  }
  box.hidden = false;
}

function renderBlock(block, position, titles, onOpen, signal) {
  const item = el("li", "today-item");
  item.dataset.state = block.done ? "done" : block.started ? "started" : "todo";

  const button = el("button", "today-item-btn");
  button.type = "button";
  button.addEventListener("click", () => onOpen(block.featureId), { signal });

  const mark = el("span", "today-mark", block.done ? "✓" : String(position));
  mark.setAttribute("aria-hidden", "true");

  const text = el("span", "today-item-text");
  text.append(
    el("span", "today-item-title", titles.get(block.featureId) ?? block.featureId),
    el("span", "today-item-slot", block.label)
  );

  const meta = el("span", "today-item-meta", blockMeta(block));

  button.append(mark, text, meta);
  item.appendChild(button);
  return item;
}
