import { action, createOptimisticStore, createSignal, refresh } from "solid-js";
import { Button, Checkbox, Empty, Field, Input, List, Row, Screen } from "ui";
import { add, list, set_done } from "../../server/index.ts";

export const entrypoint = true;
export const description = "Add tasks and tick them off";

export default function Tasks() {
  const [title, setTitle] = createSignal("");
  const [shown, setShown] = createOptimisticStore(() => list({}), { tasks: [] as { id: string; title: string; done: boolean }[] });

  const create = action(async function* (text: string) {
    setShown((state) => {
      state.tasks = [{ id: `task_${crypto.randomUUID()}`, title: text, done: false }, ...state.tasks];
    });
    setTitle("");
    await add({ title: text });
    yield;
    refresh(shown);
  });

  const tick = action(async function* (id: string, done: boolean) {
    setShown((state) => {
      for (const task of state.tasks) if (task.id === id) task.done = done;
    });
    await set_done({ id, done });
    yield;
    refresh(shown);
  });

  return (
    <Screen heading="Tasks">
      <Field label="New task">
        <Input value={title()} placeholder="What needs doing?" onChangeText={setTitle} onSubmitEditing={() => title().trim() && void create(title().trim())} />
      </Field>
      <Button disabled={!title().trim()} onPress={() => void create(title().trim())}>Add Task</Button>
      <List each={shown.tasks} keyed={(task) => task.id}>
        {(task) => <Row control={<Checkbox value={task().done} onValueChange={(done) => void tick(task().id, done)} aria-label={task().title} />} heading={task().title} />}
      </List>
      {shown.tasks.length === 0 && <Empty>Nothing to do.</Empty>}
    </Screen>
  );
}
