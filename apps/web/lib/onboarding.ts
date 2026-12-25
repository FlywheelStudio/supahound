// The onboarding checklist (PRD, Onboarding). One source of truth for the order and the copy. The
// last step is the first watched project: email alerts are on from there (decision 030). A step is "done" from data, never from a client flag.

export type StepId = "account" | "workspace" | "card" | "connect" | "projects";

export interface StepState {
  hasWorkspace: boolean;
  // Null when billing is off (self-hosting): the card step is left out (decision 028).
  hasCard: boolean | null;
  connections: number;
  projects: number;
}

export interface Step {
  id: StepId;
  title: string;
  detail: string;
  done: boolean;
}

export function onboardingSteps(s: StepState): Step[] {
  const steps: Step[] = [
    { id: "account", title: "Sign in", detail: "Your email is your account.", done: true },
    { id: "workspace", title: "Create a workspace", detail: "One per agency or company. Invite your team later.", done: s.hasWorkspace },
    { id: "card", title: "Add a card", detail: "Your bank confirms it with a $1 hold, released at once. The 7-day free trial starts later, with your first project.", done: s.hasCard === true },
    { id: "connect", title: "Connect Supabase", detail: "Read-only access to logs and policies. No service-role key, ever.", done: s.connections > 0 },
    { id: "projects", title: "Choose projects", detail: "Pick what Supahound watches. Email alerts are on from the start.", done: s.projects > 0 },
  ];
  return s.hasCard === null ? steps.filter((step) => step.id !== "card") : steps;
}

export function currentStep(steps: Step[]): Step | undefined {
  return steps.find((s) => !s.done);
}
