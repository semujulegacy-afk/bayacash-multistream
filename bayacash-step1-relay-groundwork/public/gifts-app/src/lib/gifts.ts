export type Gift = {
  id: number;
  name: string;
  coins: number;
  coinsDisplay: string;
  description: string;
  hex: string;
  image: string;
  animal: string;
};

export const gifts: Gift[] = [
  {
    id: 1,
    name: "I Got You",
    coins: 1,
    coinsDisplay: "1",
    description: "A gentle promise. I've got your back.",
    hex: "#00e5ff",
    image: "/gifts/gift-1.png",
    animal: "Dove",
  },
  {
    id: 2,
    name: "I'm Rising",
    coins: 5,
    coinsDisplay: "5",
    description: "Watch me climb. The fire is lit.",
    hex: "#ff6600",
    image: "/gifts/gift-2.png",
    animal: "Fox",
  },
  {
    id: 3,
    name: "I Strike",
    coins: 10,
    coinsDisplay: "10",
    description: "Power. Passion. Unstoppable.",
    hex: "#cc00ff",
    image: "/gifts/gift-3.png",
    animal: "Tiger",
  },
  {
    id: 4,
    name: "I Hold You High",
    coins: 50,
    coinsDisplay: "50",
    description: "You soar. I am your wings.",
    hex: "#0088ff",
    image: "/gifts/gift-4.png",
    animal: "Eagle",
  },
  {
    id: 5,
    name: "I Stand Above All",
    coins: 100,
    coinsDisplay: "100",
    description: "The pack follows. I lead.",
    hex: "#ffd700",
    image: "/gifts/gift-5.png",
    animal: "Wolf",
  },
  {
    id: 6,
    name: "I Am A Legend",
    coins: 500,
    coinsDisplay: "500",
    description: "Not just a supporter. A legend.",
    hex: "#ff00cc",
    image: "/gifts/gift-6.png",
    animal: "Lion",
  },
  {
    id: 7,
    name: "I Own The Room",
    coins: 1000,
    coinsDisplay: "1K",
    description: "All eyes on me. Every room.",
    hex: "#ff8800",
    image: "/gifts/gift-7.png",
    animal: "Panther",
  },
  {
    id: 8,
    name: "I Rule The World",
    coins: 2500,
    coinsDisplay: "2.5K",
    description: "Ancient power. Unstoppable force.",
    hex: "#00ff88",
    image: "/gifts/gift-8.png",
    animal: "Dragon",
  },
  {
    id: 9,
    name: "I Am Untouchable",
    coins: 5000,
    coinsDisplay: "5K",
    description: "Rare. Unreachable. Beyond measure.",
    hex: "#88ddff",
    image: "/gifts/gift-9.png",
    animal: "Snow Leopard",
  },
  {
    id: 10,
    name: "I Am Eternal",
    coins: 22000,
    coinsDisplay: "22K",
    description: "Time bends. Legends remain forever.",
    hex: "#dd44ff",
    image: "/gifts/gift-10.png",
    animal: "Phoenix",
  },
];
