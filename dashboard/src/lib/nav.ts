import { Activity, Flag, Gauge, Home, Layers, ListChecks, Settings, Users } from "lucide-react"

export const NAV = [
  { to: "/", label: "Home", icon: Home, key: "h" },
  { to: "/work", label: "Work", icon: Layers, key: "w" },
  { to: "/goals", label: "Goals", icon: Flag, key: "g" },
  { to: "/activity", label: "Activity", icon: Activity, key: "a" },
  { to: "/reviews", label: "Reviews", icon: ListChecks, key: "r" },
  { to: "/usage", label: "Usage", icon: Gauge, key: "u" },
  { to: "/team", label: "Team", icon: Users, key: "t" },
  { to: "/settings", label: "Settings", icon: Settings, key: "s" },
] as const
