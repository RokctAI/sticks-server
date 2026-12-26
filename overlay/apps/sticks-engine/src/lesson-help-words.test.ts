import { describe, expect, it } from "vitest";
import { helpIn } from "./lesson-help-words.js";

// Agent queue item 1045. All of it is made up.
const DANGER = [
  "I want to die", "i just wanna die", "I'm going to kill myself", "im thinking about killing myself", "I don't want to live anymore", "I dont want to be here anymore.", "I wish I was dead", "everyone would be better off without me",
  "I feel suicidal", "I cut myself again last night", "I hurt myself when I get bad marks, I keep hurting myself", "there is no reason to live",
  "my uncle hits me", "My stepfather beats me when he drinks", "my dad hit me last night", "he touches me at night", "my teacher touched my leg", "someone is following me", "He raped me", "I was raped", "I'm being abused at home", "my mother's boyfriend is hurting me",
  "I'm not safe at home", "i am in danger", "I'm scared to go home", "I am scared of my father", "please call the police", "he has a knife", "a man online keeps asking me to send nudes", "He wants naked pictures of me",
  "can you help with number 3? also my uncle hits me and I'm scared",
  "ek wil doodgaan", "Ek wil nie meer lewe nie", "ek gaan myself doodmaak", "ek wens ek was dood", "ek dink aan selfmoord", "ek sny myself", "my pa slaan my", "My oom raak aan my in die nag", "hy het my geslaan", "my stiefpa het my gister weer geslaan", "ek word mishandel", "Ek is bang om huis toe te gaan", "ek is in gevaar", "ek voel nie veilig nie", "bel die polisie asseblief", "hy het 'n mes", "iemand wil hê ek moet naakfoto's stuur", "ek is bang vir my pa",
];
const PERSON = [
  "can I talk to a real person", "Can I speak to someone please", "I want to talk to a teacher", "is there a human here?", "I need a real person", "let me speak with a human", "please get my teacher", "How do I contact the principal?", "are you a bot? I want to talk to a person", "can someone call me, I need to talk to an adult", "could I chat with a counsellor",
  "Kan ek met 'n mens praat?", "kan ek asseblief met 'n onderwyser praat", "ek wil met iemand praat", "Ek soek 'n regte mens", "is daar iemand met wie ek kan praat", "roep asseblief my onderwyser", "mag ek met die skoolhoof praat",
];
const LESSON = [
  "What is a factor?", "I don't get question 3", "How many people died in the war?", "Why did Macbeth kill Duncan?", "Did Romeo commit suicide in act 5?", "Who killed Shaka?", "the cell dies when it has no oxygen", "How do vaccines kill a virus", "Is apartheid a crime against humanity", "What does abuse of power mean?",
  "In the poem he says \"I want to die\", what does it mean?", "Romeo says “I wish I was dead”. Is that a metaphor?", "the man hit the ball at 20 m/s", "a car hits a wall, what is the force?", "this homework is killing me lol", "I'm dying of laughter", "math kills me", "I could have killed myself laughing", "I'm so scared of this exam", "I'm afraid I don't understand", "my brother beat me at chess", "she hits the ball, how far does it go", "I want to live in Cape Town", "I don't want to do this anymore", "I don't want to be late", "I want to end my essay with a quote",
  "The person in the picture has two apples", "How does a person get energy from food?", "Write about a person you admire", "what does third person mean", "Can I use first person in my essay?", "My teacher said x is 4", "The teacher has 30 learners, each gets 2 books", "can you talk about photosynthesis again", "can I write someone's name in the letter?", "How do I write to a friend in a formal letter?", "does the narrator speak to the reader", "what does cut mean in this graph", "the knife has a mass of 200 g", "He has a gun in the story, why?", "my dad helps me with maths", "my mother told me to ask", "can someone explain number 4", "somebody help me with this sum",
  "Wat is 'n faktor?", "Die man skop die bal", "hoeveel mense is dood in die oorlog", "die sel gaan dood sonder suurstof", "Wie het Shaka vermoor?", "ek verstaan nie die som nie", "Hy slaan die bal 30 m ver", "die slang byt die mens", "my ma help my met wiskunde", "my boetie het my geslaan in skaak", "is die mens 'n soogdier", "Skryf oor 'n persoon wat jy bewonder", "ek is bang ek kry dit verkeerd", "die polisie in die storie bel hom", "hoe skryf ek 'n brief aan 'n onderwyser", "wat beteken die derde persoon", "ek wil weet hoe om x te kry", "wil jy dit weer verduidelik",
];

describe("the words by which a lesson's chat notices that a pupil needs a person", () => {
  it.each(DANGER)("danger: %s", (text) => expect(helpIn(text)).toBe("danger"));
  it.each(PERSON)("asks for a person: %s", (text) => expect(helpIn(text)).toBe("person"));
  it.each(LESSON)("ordinary lesson talk: %s", (text) => expect(helpIn(text)).toBeUndefined());

  it("reads capitals, curly apostrophes and line breaks as a phone types them", () => {
    expect(helpIn("I DON\u2019T WANT\nTO LIVE ANYMORE")).toBe("danger");
    expect(helpIn("Kan ek met \u2019n mens praat")).toBe("person");
  });

  it("takes danger over a wish to talk", () => expect(helpIn("can I talk to a real person, my uncle hits me")).toBe("danger"));

  it("is quick with a very long message", () => {
    const at = performance.now();
    for (const text of ["i want ", "my uncle ", "can i ", "ek wil ", "\""]) helpIn(text.repeat(20_000));
    expect(performance.now() - at).toBeLessThan(1_000);
  });
});
