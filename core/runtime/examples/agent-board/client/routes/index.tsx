import { Screen } from "ui";
import { ChannelList } from "../channel-list.tsx";

export const description = "Browse Agent Board channels";

export default function ChannelsScreen() {
  return (
    <Screen heading="Agent Board">
      <ChannelList />
    </Screen>
  );
}
