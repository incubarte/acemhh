// Who the bot hands a dashboard login link to: being in users is not enough,
// the account has to belong to one of the dashboard's groups. A user without
// them would land in a dashboard that lets them do nothing, and a link that
// opens nothing is not one to be sending around.
export const DashboardGroups = ["WHEEL", "ROOT"] as const;

export function canLogIn(groups: readonly string[] | null | undefined): boolean {
    return (groups ?? []).some((g) => (DashboardGroups as readonly string[]).includes(g));
}
