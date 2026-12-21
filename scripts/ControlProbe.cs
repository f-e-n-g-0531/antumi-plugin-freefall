using System;
using System.IO;
using System.Windows.Forms;
using System.Drawing;

class ControlProbe : Form {
    protected override bool ShowWithoutActivation { get { return true; } }
    static ControlProbe CreateProbe(string output, string suffix, Point origin, bool live) {
        var form = new ControlProbe { Text = "Freefall Control Test" + suffix, ClientSize = new Size(520, 210),
            StartPosition = FormStartPosition.Manual, Location = origin, ShowInTaskbar = false };
        form.TopMost = live;
        var box = new TextBox { Name="Input", Location = new Point(30,30), Width = 450, Font = new Font("Arial", 18) };
        var button = new Button { Text="Apply", Location = new Point(30,95), Width = 170, Height = 55 };
        var result = new Label { Location = new Point(30,170), Width = 450, Text = "Waiting" };
        button.Click += delegate { result.Text = "Applied " + box.Text; File.WriteAllText(output, result.Text); };
        if (suffix.Length > 0) {
            // Legacy .NET TextBox shortcuts vary. Require the actual key combination.
            box.KeyDown += delegate(object sender, KeyEventArgs e) {
                if (e.Control && e.KeyCode == Keys.A) {
                    box.SelectAll();
                    e.SuppressKeyPress = true;
                    File.AppendAllText(output + ".keys", "A");
                }
            };
            var pad = new Panel { Location = new Point(230,95), Size = new Size(245,55), BackColor = Color.LightBlue };
            int start = -1;
            pad.MouseDown += delegate(object sender, MouseEventArgs e) { start = e.X; pad.Focus(); };
            pad.MouseUp += delegate(object sender, MouseEventArgs e) {
                if (start >= 0 && e.X - start > 80) File.WriteAllText(output + ".drag", "drag");
                start = -1;
            };
            pad.MouseWheel += delegate(object sender, MouseEventArgs e) {
                if (e.Delta < 0) File.WriteAllText(output + ".wheel", "down");
            };
            form.Controls.Add(pad);
        }
        form.Controls.AddRange(new Control[] {box,button,result});
        return form;
    }
    [STAThread] static void Main(string[] args) {
        bool pair = args.Length > 1 && args[1] == "--pair";
        var form = CreateProbe(args[0], pair ? " A" : "", new Point(120,120), args.Length > 1);
        if (pair) {
            var origin = args.Length == 4 ? new Point(int.Parse(args[2])+100, int.Parse(args[3])+100) : new Point(120,405);
            var second = CreateProbe(args[0]+".b", " B", origin, true);
            second.Show();
        }
        var timer = new Timer {Interval = 90000};
        timer.Tick += delegate { form.Close(); };
        timer.Start();
        Application.Run(form);
    }
}
