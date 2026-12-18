using System;
using System.IO;
using System.Windows.Forms;
using System.Drawing;

class ControlProbe : Form {
    protected override bool ShowWithoutActivation { get { return true; } }
    [STAThread] static void Main(string[] args) {
        var form = new ControlProbe { Text = "Freefall Control Test", ClientSize = new Size(520, 210),
            StartPosition = FormStartPosition.Manual, Location = new Point(120,120), ShowInTaskbar = false };
        var box = new TextBox { Name="Input", Location = new Point(30,30), Width = 450, Font = new Font("Arial", 18) };
        var button = new Button { Text="Apply", Location = new Point(30,95), Width = 170, Height = 55 };
        var result = new Label { Location = new Point(30,170), Width = 450, Text = "Waiting" };
        button.Click += delegate { result.Text = "Applied " + box.Text; File.WriteAllText(args[0], result.Text); };
        form.Controls.AddRange(new Control[] {box,button,result});
        var timer = new Timer {Interval = 90000};
        timer.Tick += delegate { form.Close(); };
        timer.Start();
        Application.Run(form);
    }
}
