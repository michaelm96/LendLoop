import { TaskSetupMFA } from "@clerk/nextjs";

export default function SetupMfaPage() {
  return <TaskSetupMFA redirectUrlComplete="/tools" />;
}
