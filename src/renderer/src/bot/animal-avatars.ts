/// <reference types="vite/client" />
import { botAnimals } from "../../../shared/bot-animals";
import type { Language } from "../../../shared/contracts";
import { activeLanguage } from "../locale";

/** The animal pictures, bundled with the app (256px JPEG, drawn for Moshi with an image model). */
const pictures = import.meta.glob<string>("./animals/*.jpg", { eager: true, query: "?url", import: "default" });

const animalLabelsEn: Record<string, string> = {
  fox: "Fox", cat: "Cat", shiba: "Shiba", panda: "Panda", owl: "Owl", turtle: "Turtle",
  whale: "Whale", penguin: "Penguin", bear: "Bear", rabbit: "Rabbit", koala: "Koala", lion: "Lion",
  tiger: "Tiger", raccoon: "Raccoon", hedgehog: "Hedgehog", otter: "Otter", hamster: "Hamster", frog: "Frog",
  monkey: "Monkey", elephant: "Elephant", octopus: "Octopus", seal: "Seal", clownfish: "Clownfish", redpanda: "Red panda",
};

export function animalPicture(id: string): string | undefined {
  return pictures[`./animals/${id}.jpg`];
}

export function animalLabel(animal: { id: string; label: string }, language?: Language): string {
  return activeLanguage(language) === "en" ? (animalLabelsEn[animal.id] ?? animal.id) : animal.label;
}

export { botAnimals };
